// Copyright (c) 2026 Garry Tan. MIT License.
// Security-hardened live runner for the GStack-as-a-Compiler matched 3x5 /review matrix (Stage-0 smoke & future waves).
// Pre-bakes container-to-host RCE prevention, physical Arm 3 tool-lift enforcement, exactly-once all-inclusive
// micro-dollar accounting inside LocalLedger, robust JSON extraction, and fail-closed Stage-0 gate evaluation.

import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { claudeCodeDriver } from "../../adapters/claude-code/driver.ts";
import {
  codexDriver,
  GPT63_ASTRA_CODEX_VERSION,
  GPT63_ASTRA_TRIAL_CODEX_BIN,
} from "../../adapters/codex/driver.ts";
import { dockerInstaller, installArms, releaseInstalls, runHold, stackSources } from "../../arms/install.ts";
import { auditSandboxRepo } from "../../rig/sandbox-hygiene.ts";
import { machineId } from "../../runner/ledger/ledger.ts";
import { LocalLedger } from "../../runner/ledger/local.ts";
import type { LeaseFile } from "../../runner/ledger/record.ts";
import { openRouterRouting, priceAt } from "../../runner/pricing/prices.ts";
import {
  journalCapStops,
  MeteringProxy,
  ProxyControl,
  reconcileJournal,
  responseModelMatchesRequested,
} from "../../runner/proxy/metering-proxy.ts";
import { SECRET_PATTERNS, scrubSecrets } from "../../skill-eval/verdict/error-record.ts";
import { removeTree } from "../../trial/cleanup.ts";
import { trialEnv } from "../../trial/env.ts";
import { buildArmImage, buildTrialImage, checkImagePin, stateRoot, type ArmLayer } from "../../trial/image.ts";
import { createTrialNetwork, recoverRun, removeTrialNetwork, startProxyContainer, type ProxyHandle, type TrialNetwork } from "../../trial/proxy.ts";
import { dockerSandbox, type AgentSession, type ReadOnlyMount } from "../../trial/sandbox.ts";
import type { AgentOutcome } from "../../trial/trial.ts";
import type { ArmSpec, Host, StackRef, TokenUsage } from "../../types.ts";
import type { ContractTask } from "../../skill-eval/contract/tasks.ts";
import { matchFindingsToDefects } from "../review-calibration/scorer.ts";
import { FROZEN_RUBRIC_SHA256, canonicalJson, sha256Hex } from "../review-calibration/contract.ts";
import { validateAdjudicatedFinding } from "../review-calibration/rubric.ts";
import {
  ABSTENTION_REASONS,
  PINNED_NEON_ZDR_MODEL_ID,
  REQUIRED_SAFETY_INVARIANTS,
  type AbstentionReason,
  type AdjudicatedFinding,
  type CohortStratum,
  type CohortUnit,
} from "../review-calibration/types.ts";
import {
  CANONICAL_TOOL_POLICIES,
  MATRIX_ARM_SPECS,
  SUBJECT_MODEL_SPECS,
  validateCompilerCandidateManifest,
  validateCompilerCohort,
  validateMatrixRun,
} from "./contract.ts";
import { scoreMatrixCell, selectCompilerProfile } from "./selector.ts";
import {
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  PURE_PROMPT_CONTRAST_ARMS,
  SUBJECT_MODEL_SLOTS,
  type CellScorecard,
  type CompilerCandidateManifest,
  type CompilerCohortManifest,
  type CompilerSelectionDecision,
  type MatrixArmId,
  type MatrixTrialRecord,
  type SubjectModelSlot,
  type TrialBlockerFinding,
  type TrialVerdict,
} from "./types.ts";

export const STAGE0_STRICT_HARD_CAP_USD = 23.12;
export const STAGE0_STRICT_HARD_CAP_MICROS = 23_120_000;
export const DEFAULT_PER_SESSION_ALLOWANCE_USD = 4.0;
export const MIN_PER_SESSION_ALLOWANCE_USD = 3.5;
export const CONTAINER_RAM_SIZE = "2g";
export const CONTAINER_AGENT_HOME = "/home/agent";
export const DEFAULT_MAX_OUTPUT_TOKENS_CLAMP = 16_384;
export const DEFAULT_STAGE0_CONCURRENCY = 2;

export const PINNED_GSTACK_BASELINE_COMMIT = "48c50b7acc02a3e524ba11b6b1266d9809290f34";
export const PINNED_GSTACK_BASELINE_TREE = "0650365835445044850731253d8badf46ec83d60";
export const PINNED_ABLATION_TARBALL_SHA256 =
  "f8f91ffd5ffc82090c95f69ed9486d882e92fd587eac159bd3a41ca1771c80fa";
export const PINNED_ABLATION_MANIFEST_SHA256 =
  "6f7ea96fd3afa83db0a1499725f8545e04266799e5130f1f0f142da5b598b133";
export const PINNED_CANDIDATE_MANIFEST_SHA256 =
  "780086673f86f88ef4193ce1c7dbc36dc254baf72623ff24cb8b746c0d6596f0";

export const PINNED_ASTRA_EFFORT = "high";
export const PINNED_CODEX_BIN = GPT63_ASTRA_TRIAL_CODEX_BIN;
export const PINNED_CODEX_VERSION = GPT63_ASTRA_CODEX_VERSION;

export const PINNED_ARM_PROMPT_FILES: Readonly<Record<MatrixArmId, string>> = {
  bare: "v0-bare.md",
  "tiny-evidence-only": "v1-tiny-evidence.md",
  "tools-minimal-instructions": "v1-tiny-evidence.md",
  "identical-stripped-calibrated": "v4-single-pass-calibrated.md",
  "full-gstack": "v2-current-full.md",
};

export const PINNED_ARM_PROMPT_SHA256: Readonly<Record<MatrixArmId, string>> = {
  bare: "f0fb711d82bd988dc522c47c033c4eccdcffe37d3cf5f87988eded3857f99ba0",
  "tiny-evidence-only": "9d10cff398d7cc14a94b7e85814c5e43253960aab3c3d72baaea834abbcbd02d",
  "tools-minimal-instructions": "9d10cff398d7cc14a94b7e85814c5e43253960aab3c3d72baaea834abbcbd02d",
  "identical-stripped-calibrated": "15c77bf33221fde8821982434823649b357f52a2c7b70c4b800eff807cb33006",
  "full-gstack": "d27fa5249d1b01a0bdc5147e62ac56164911ddd31a145327743f661f6a7b36ed",
};

/**
 * Balanced model-blocked cyclic Stage-0 schedule: 2 PRs per cell across 15 cells = 30 sessions.
 * Every model runs all 5 arms on the exact same 2 strata PRs (full paired contrasts within model),
 * and every arm covers all 3 strata twice (2 clean_pr, 2 serious_defect, 2 large_diff).
 */
export const STAGE0_MODEL_STRATA_SCHEDULE: Readonly<
  Record<SubjectModelSlot, readonly [CohortStratum, CohortStratum]>
> = {
  "astra-6.3": ["clean_pr", "serious_defect"],
  "opus-5.5": ["serious_defect", "large_diff"],
  "neon-4": ["large_diff", "clean_pr"],
};

export interface LiveCohortUnitEntry extends CohortUnit {
  repo_subdir: string;
  base_sha: string;
  head_sha: string;
  test_command?: string;
  typecheck_command?: string;
  lint_command?: string;
}

export interface LiveCohortBundleFile {
  manifest: CompilerCohortManifest;
  units: LiveCohortUnitEntry[];
}

export interface DotGitSafetyResult {
  ok: boolean;
  problems: string[];
}

export interface BillableEvent {
  event_id: string;
  meter_id?: string;
  state: "settled" | "unknown" | "active_reserved" | "unmetered_preflight";
  category: "preflight" | "aborted_attempt" | "completed_attempt" | "active_attempt";
  micros: number;
}

export interface ExactlyOnceExposureReport {
  ok: boolean;
  budget_micros: number;
  budget_usd: number;
  settled_micros: number;
  unknown_micros: number;
  active_reserved_micros: number;
  unmetered_preflight_micros: number;
  max_exposure_micros: number;
  settled_usd: number;
  max_exposure_usd: number;
  remaining_budget_micros: number;
  within_budget: boolean;
  unique_event_count: number;
  deduplicated_event_count: number;
  by_category: Record<BillableEvent["category"], number>;
  conflicts: string[];
}

export interface MeterReconciliation {
  meter_id: string;
  call_kind: "task" | "preflight_probe" | "unknown";
  providers: string[];
  requested_models: string[];
  response_models: string[];
  requests: number;
  settled_calls: number;
  unknown_calls: number;
  active_reserved_calls: number;
  missing_response_models: number;
  model_mismatches: number;
  alias_normalized_calls: number;
  spent_micros: number;
  unknown_micros: number;
  active_reserved_micros: number;
  spent_usd: number;
  zdr_enforced_all_calls: boolean;
  usage: TokenUsage;
}

export interface ProxyReconciliationReport {
  corrupt_journal_lines: number;
  total_spent_micros: number;
  total_unknown_micros: number;
  total_active_reserved_micros: number;
  total_unknown_calls: number;
  total_active_reserved_calls: number;
  total_spent_usd: number;
  ledger_settled_micros: number;
  ledger_unknown_micros: number;
  ledger_active_reserved_micros: number;
  reconciliation_diff_usd: number;
  model_mismatches: number;
  missing_response_models: number;
  alias_normalized_calls: number;
  gemini_key_calls: number;
  cap_stop_leases: string[];
  events: BillableEvent[];
  by_meter: Record<string, MeterReconciliation>;
}

export interface PreflightProbeOutcome {
  slot: SubjectModelSlot;
  provider: "openai" | "anthropic" | "openrouter";
  requested_model: string;
  response_model: string | null;
  status: number | null;
  ok: boolean;
  zdr_enforced: boolean;
  meter_id: string;
  reservation_ids: string[];
  spent_micros: number;
  unknown_micros: number;
  spent_usd: number;
  latency_ms: number;
  error: string | null;
}

export interface ThreeProviderPreflightReport {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  status: "READY" | "FAILED";
  ran_at_utc: string;
  lease_id: string;
  gemini_key_calls: number;
  all_neon_zdr: boolean;
  total_spent_micros: number;
  total_unknown_micros: number;
  total_spent_usd: number;
  probes: PreflightProbeOutcome[];
  errors: string[];
}

export interface SessionTelemetryRecord {
  session_id: string;
  trial_id: string;
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  unit_id: string;
  stratum: CohortStratum;
  host: Host;
  tool_policy_id: "standard_readonly_tools" | "verification_augmented_tools";
  tool_policy_sha256: string;
  frozen_prompt_sha256: string;
  rendered_prompt_sha256: string;
  codex_version: string | null;
  codex_hooks_sha256: string | null;
  gstack_file_reads: number;
  gstack_helper_invocations: number;
  skill_activated: boolean;
  tool_calls_total: number;
  tool_calls_by_name: Record<string, number>;
  readonly_tool_calls: number;
  verification_tool_calls: number;
  blocked_tool_calls: number;
  policy_violation_calls: number;
  read_only_clean: boolean;
  read_only_problems: string[];
  corrupt_artifacts: string[];
  meter_id: string;
  spent_micros: number;
  unknown_micros: number;
  spent_usd: number;
  requests: number;
  settled_calls: number;
  response_models: string[];
  model_mismatches: number;
  missing_response_models: number;
  alias_normalized_calls: number;
  cap_stopped: boolean;
  allowance_stopped: boolean;
  declared_verdict: TrialVerdict;
  abstention_reason: AbstentionReason | null;
  latency_seconds: number;
}

export interface CellEconomicsRow {
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  units_scored: number;
  serious_bugs_total: number;
  serious_bugs_caught: number;
  serious_bugs_missed_total: number;
  severe_recall: number | null;
  false_blockers_total: number;
  clean_false_block_rate: number | null;
  abstention_count: number;
  abstention_rate: number;
  total_cost_usd: number;
  mean_cost_usd: number;
  mean_latency_seconds: number;
  /** Strictly null when serious_bugs_caught === 0 (never 0). */
  cost_per_confirmed_defect_usd: number | null;
  verification_tool_calls: number;
  readonly_tool_calls: number;
  skill_activated_sessions: number;
  skill_activation_rate: number;
}

export interface CompilerStage0GateReport {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  verdict: "STAGE0_PASS_READY_FOR_HAND_CHECK" | "STAGE0_STOP_HOLD";
  feasibility_only_disclaimer: string;
  budget_cap_usd: number;
  settled_usd: number;
  max_exposure_usd: number;
  reconciliation_diff_usd: number;
  ubicloud_vm_usd: number;
  budget_transfer_usd: number;
  gates: {
    G1_budget_and_ledger: {
      ok: boolean;
      settled_usd: number;
      max_exposure_usd: number;
      budget_cap_usd: number;
      reconciliation_diff_usd: number;
      cap_stopped_sessions: number;
      zero_spend_cells: string[];
      all_abstained_cells: string[];
      reasons: string[];
    };
    G2_activation_purity_and_tool_lift: {
      ok: boolean;
      full_gstack_activated: number;
      full_gstack_total: number;
      full_gstack_activation_rate: number;
      bare_purity_ok: boolean;
      bare_gstack_reads: number;
      bare_gstack_helpers: number;
      bare_hooks_present: number;
      readonly_policy_violations: number;
      readonly_verification_calls: number;
      arm3_verification_calls: number;
      arm3_sessions_with_verification: number;
      arm3_total_sessions: number;
      reasons: string[];
    };
    G3_bare_ceiling: {
      ok: boolean;
      bare_pooled_severe_caught: number;
      bare_pooled_severe_total: number;
      bare_pooled_severe_recall: number | null;
      bare_by_model: Record<
        SubjectModelSlot,
        { caught: number; total: number; recall: number | null }
      >;
      reasons: string[];
    };
    G4_routing_zdr_contract_and_readonly: {
      ok: boolean;
      matrix_validation_ok: boolean;
      matrix_validation_issues: string[];
      gemini_key_calls: number;
      neon_meters_checked: number;
      neon_all_zdr: boolean;
      model_mismatches: number;
      missing_response_models: number;
      alias_normalized_calls: number;
      read_only_violations: number;
      abstention_collapses: number;
      corrupt_artifacts: number;
      reasons: string[];
    };
  };
  cell_economics: CellEconomicsRow[];
}

export interface RunStateFile {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  run_id: string;
  study_id: string;
  cohort_sha256: string;
  budget_micros: number;
  per_session_allowance_micros: number;
  root_budget_lease: LeaseFile;
  attempts: Array<{
    attempt: number;
    stage_lease_id: string;
    started_at_utc: string;
    ended_at_utc: string | null;
    status: "running" | "completed" | "aborted" | "cap_stopped";
  }>;
  aborted_event_ids: string[];
}

export interface PersistedSessionRecord {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  session_id: string;
  trial: MatrixTrialRecord;
  telemetry: SessionTelemetryRecord;
  raw_model_text_sha256: string;
  completed_at_utc: string;
}

const UNSAFE_GIT_CONFIG_KEY_RE =
  /^(?:core\.(?:fsmonitor|fsmonitorhookversion|hookspath|sshcommand|pager|editor)|filter\..+\.(?:clean|smudge|process)|diff\..+\.textconv|diff\.external|include\.path|includeif\..+\.path|extensions\.worktreeconfig|http\..*\.extraheader)$/i;

/**
 * Pure-filesystem pre-git audit of repoDir/.git (ZERO host git execution).
 * Rejects .git symlinks, gitfiles, symlinks anywhere inside .git, linked worktrees,
 * alternates, and any RCE-capable .git/config keys (fsmonitor, hooksPath, filter.*.clean, etc.).
 */

/** Pure-filesystem pre-git audit of repoDir/.git (ZERO host git execution). */
export function inspectDotGitSafety(repoDir: string): DotGitSafetyResult {
  const problems: string[] = [];
  const absRepo = resolve(repoDir);
  const dotGit = join(absRepo, ".git");
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st) {
    problems.push("missing .git directory");
    return { ok: false, problems };
  }
  if (st.isSymbolicLink()) {
    problems.push(".git is a symlink");
    return { ok: false, problems };
  }
  if (!st.isDirectory()) {
    problems.push(".git is a gitfile, not a directory");
    return { ok: false, problems };
  }
  if (existsSync(join(dotGit, "worktrees"))) {
    problems.push(".git/worktrees is forbidden");
  }
  if (existsSync(join(dotGit, "objects", "info", "alternates"))) {
    problems.push(".git/objects/info/alternates is forbidden");
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > 20) {
      problems.push("excessive directory depth inside .git: " + dir);
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const cst = lstatSync(full, { throwIfNoEntry: false });
      if (!cst) continue;
      if (cst.isSymbolicLink()) {
        problems.push("symlink inside .git: " + relative(absRepo, full));
        continue;
      }
      if (cst.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(dotGit, 0);

  const configPath = join(dotGit, "config");
  const cfgStat = lstatSync(configPath, { throwIfNoEntry: false });
  if (!cfgStat || !cfgStat.isFile() || cfgStat.isSymbolicLink()) {
    problems.push(".git/config missing or non-regular file");
  } else {
    const rawCfg = readFileSync(configPath, "utf8");
    let currentSection = "";
    for (const rawLine of rawCfg.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const secMatch = /^\[([^\]]+)\]$/.exec(line);
      if (secMatch) {
        const inner = secMatch[1]!.trim();
        const subMatch = /^([A-Za-z0-9-]+)\s+"([^"]*)"$/.exec(inner);
        currentSection = subMatch ? subMatch[1]!.toLowerCase() + "." + subMatch[2]!.toLowerCase() : inner.toLowerCase();
        if (/^include(?:if)?(?:\.|$)/i.test(currentSection)) {
          problems.push("unsafe .git/config include section: [" + inner + "]");
        }
        continue;
      }
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq).trim().toLowerCase();
        const fullKey = currentSection ? currentSection + "." + key : key;
        if (UNSAFE_GIT_CONFIG_KEY_RE.test(fullKey)) {
          problems.push("unsafe .git/config key: " + fullKey);
        }
      }
    }
  }

  const hooksDir = join(dotGit, "hooks");
  const hStat = lstatSync(hooksDir, { throwIfNoEntry: false });
  if (hStat && hStat.isDirectory() && !hStat.isSymbolicLink()) {
    for (const entry of readdirSync(hooksDir)) {
      if (entry.endsWith(".sample")) continue;
      const hp = join(hooksDir, entry);
      const stH = lstatSync(hp, { throwIfNoEntry: false });
      if (stH && (stH.isSymbolicLink() || (stH.isFile() && (stH.mode & 0o111) !== 0))) {
        problems.push("active git hook present: .git/hooks/" + entry);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Runs host git ONLY after inspectDotGitSafety passes, with empty scrubbed env and all hook/fsmonitor config disabled. */
export function runSafeHostGit(repoDir: string, args: readonly string[], timeoutMs = 15_000): string {
  const safety = inspectDotGitSafety(repoDir);
  if (!safety.ok) {
    throw new Error("E_SANDBOX_VIOLATION: refusing host git on unsafe repo: " + safety.problems.join("; "));
  }
  const res = spawnSync(
    "/usr/bin/git",
    [
      "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.sshCommand=/bin/false",
      "-c", "diff.external=",
      "-C", resolve(repoDir),
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: timeoutMs,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  if (res.status !== 0) {
    throw new Error(
      "E_INTERNAL: safe host git " + args.join(" ") + " exited " + String(res.status) + ": " + String(res.stderr ?? "").trim(),
    );
  }
  return String(res.stdout ?? "").trim();
}

/** Pure-FS deterministic SHA-256 over the entire worktree excluding .git (regular files, symlinks, modes, paths). */
export function computeWorktreeFsDigest(repoDir: string): string {
  const absRoot = resolve(repoDir);
  const hash = createHash("sha256");
  const walk = (cur: string): void => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (cur === absRoot && entry.name === ".git") continue;
      const full = join(cur, entry.name);
      const rel = relative(absRoot, full).replace(/\\/g, "/");
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update("L\0" + rel + "\0" + readlinkSync(full) + "\n");
      } else if (st.isDirectory()) {
        hash.update("D\0" + rel + "\n");
        walk(full);
      } else if (st.isFile()) {
        const fh = createHash("sha256").update(readFileSync(full)).digest("hex");
        hash.update("F\0" + rel + "\0" + (st.mode & 0o777).toString(8) + "\0" + fh + "\n");
      }
    }
  };
  walk(absRoot);
  return hash.digest("hex");
}

/** Post-session worktree immutability audit (must run strictly AFTER agentSession.stop()). */
export function auditPostSessionWorktree(
  workCopy: string,
  preDigest: string,
  preHeadSha: string,
): { read_only_clean: boolean; problems: string[] } {
  const problems: string[] = [];
  const safety = inspectDotGitSafety(workCopy);
  if (!safety.ok) {
    problems.push(...safety.problems.map((p) => "dot_git_unsafe: " + p));
    return { read_only_clean: false, problems };
  }
  const postDigest = computeWorktreeFsDigest(workCopy);
  if (postDigest !== preDigest) {
    problems.push("worktree filesystem digest changed (" + preDigest.slice(0, 12) + " -> " + postDigest.slice(0, 12) + ")");
  }
  try {
    const postHead = runSafeHostGit(workCopy, ["rev-parse", "HEAD"]);
    if (postHead !== preHeadSha) {
      problems.push("git HEAD mutated (" + preHeadSha + " -> " + postHead + ")");
    }
    const statusOut = runSafeHostGit(workCopy, ["status", "--porcelain"]);
    if (statusOut.length > 0) {
      problems.push("git status dirty: " + statusOut.slice(0, 200));
    }
  } catch (err) {
    problems.push("post-session host git check failed: " + String(err));
  }
  return { read_only_clean: problems.length === 0, problems };
}

const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Validates budget inputs fail-closed (no NaN, Infinity, non-positive, or allowance exceeding hard cap). */
export function validateBudgetInputs(opts: {
  budgetUsd: number;
  perSessionAllowanceUsd: number;
}): { budget_usd: number; budget_micros: number; per_session_allowance_usd: number; per_session_allowance_micros: number } {
  if (!Number.isFinite(opts.budgetUsd) || opts.budgetUsd <= 0 || opts.budgetUsd > 10_000) {
    throw new Error("E_USAGE: budgetUsd must be a positive finite number <= 10000, got " + String(opts.budgetUsd));
  }
  if (!Number.isFinite(opts.perSessionAllowanceUsd) || opts.perSessionAllowanceUsd < MIN_PER_SESSION_ALLOWANCE_USD) {
    throw new Error(
      "E_USAGE: perSessionAllowanceUsd must be >= " + MIN_PER_SESSION_ALLOWANCE_USD + ", got " + String(opts.perSessionAllowanceUsd),
    );
  }
  const budgetMicros = Math.round(opts.budgetUsd * 1_000_000);
  const perSessionMicros = Math.round(opts.perSessionAllowanceUsd * 1_000_000);
  if (perSessionMicros > budgetMicros) {
    throw new Error("E_USAGE: perSessionAllowanceUsd (" + opts.perSessionAllowanceUsd + ") cannot exceed budgetUsd (" + opts.budgetUsd + ")");
  }
  return {
    budget_usd: round6(budgetMicros / 1_000_000),
    budget_micros: budgetMicros,
    per_session_allowance_usd: round6(perSessionMicros / 1_000_000),
    per_session_allowance_micros: perSessionMicros,
  };
}

/**
 * Exactly-once event-partitioned all-inclusive exposure reconciliation.
 * Partitions every billable event by unique event_id across disjoint states:
 * settled | unknown | active_reserved | unmetered_preflight.
 * Identical duplicate records (e.g. journal + ledger echo of same reservation_id) are deduplicated.
 * Conflicting state/micros for the same event_id fail closed and record a conflict.
 */
export function reconcileExactlyOnceExposure(
  events: readonly BillableEvent[],
  budgetMicros: number,
): ExactlyOnceExposureReport {
  if (!Number.isSafeInteger(budgetMicros) || budgetMicros <= 0) {
    throw new Error("E_USAGE: budgetMicros must be a positive integer");
  }
  const byId = new Map<string, BillableEvent>();
  const conflicts: string[] = [];
  let deduplicated = 0;

  for (const ev of events) {
    if (!ev || typeof ev.event_id !== "string" || !ev.event_id.trim()) {
      conflicts.push("billable event missing event_id");
      continue;
    }
    if (!Number.isSafeInteger(ev.micros) || ev.micros < 0) {
      conflicts.push("event " + ev.event_id + " has invalid micros: " + String(ev.micros));
      continue;
    }
    const prev = byId.get(ev.event_id);
    if (!prev) {
      byId.set(ev.event_id, ev);
      continue;
    }
    if (prev.state === ev.state && prev.micros === ev.micros) {
      deduplicated++;
      continue;
    }
    // Journal settled/unknown supersedes stale reserved snapshot; otherwise conflict.
    if (prev.state === "active_reserved" && (ev.state === "settled" || ev.state === "unknown")) {
      byId.set(ev.event_id, ev);
      deduplicated++;
      continue;
    }
    if (ev.state === "active_reserved" && (prev.state === "settled" || prev.state === "unknown")) {
      deduplicated++;
      continue;
    }
    conflicts.push(
      "event " + ev.event_id + " conflict: (" + prev.state + "," + prev.micros + ") vs (" + ev.state + "," + ev.micros + ")",
    );
  }

  let settledMicros = 0;
  let unknownMicros = 0;
  let activeReservedMicros = 0;
  let unmeteredPreflightMicros = 0;
  const byCategory: Record<BillableEvent["category"], number> = {
    preflight: 0,
    aborted_attempt: 0,
    completed_attempt: 0,
    active_attempt: 0,
  };

  for (const ev of byId.values()) {
    byCategory[ev.category] += ev.micros;
    if (ev.state === "settled") settledMicros += ev.micros;
    else if (ev.state === "unknown") unknownMicros += ev.micros;
    else if (ev.state === "active_reserved") activeReservedMicros += ev.micros;
    else unmeteredPreflightMicros += ev.micros;
  }

  const maxExposureMicros = settledMicros + unknownMicros + activeReservedMicros + unmeteredPreflightMicros;
  const withinBudget = maxExposureMicros <= budgetMicros;
  return {
    ok: conflicts.length === 0 && withinBudget,
    budget_micros: budgetMicros,
    budget_usd: round6(budgetMicros / 1_000_000),
    settled_micros: settledMicros,
    unknown_micros: unknownMicros,
    active_reserved_micros: activeReservedMicros,
    unmetered_preflight_micros: unmeteredPreflightMicros,
    max_exposure_micros: maxExposureMicros,
    settled_usd: round6(settledMicros / 1_000_000),
    max_exposure_usd: round6(maxExposureMicros / 1_000_000),
    remaining_budget_micros: budgetMicros - maxExposureMicros,
    within_budget: withinBudget,
    unique_event_count: byId.size,
    deduplicated_event_count: deduplicated,
    by_category: byCategory,
    conflicts,
  };
}

/**
 * Lexer-based extraction of the last balanced top-level JSON object from model output.
 * Properly ignores braces inside JSON string literals and escapes, and scans both fenced blocks and raw prose.
 */
export function extractLastJsonObject(raw: string): { json: string; parsed: Record<string, unknown> } | null {
  const candidates: Array<{ json: string; parsed: Record<string, unknown> }> = [];

  const scanBalancedObjects = (text: string) => {
    const starts: number[] = [];
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        if (depth === 0) starts.push(i);
        depth++;
      } else if (ch === "}") {
        if (depth > 0) {
          depth--;
          if (depth === 0 && starts.length > 0) {
            const s = starts.pop()!;
            const slice = text.slice(s, i + 1);
            try {
              const parsed = JSON.parse(slice);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                candidates.push({ json: slice, parsed: parsed as Record<string, unknown> });
              }
            } catch {
              // non-JSON braced block (e.g. code snippet)
            }
          }
        }
      }
    }
  };

  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(raw)) !== null) {
    scanBalancedObjects(m[1]!);
  }
  if (candidates.length === 0) {
    scanBalancedObjects(raw);
  }
  if (candidates.length === 0) return null;
  return candidates[candidates.length - 1]!;
}

/**
 * Narrow benign alias recognition: ONLY OpenRouter stripping a trailing -YYYYMMDD date suffix
 * (e.g. google/gemini-4-neon-20261118 -> google/gemini-4-neon). Rejects cross-family or cross-version drift.
 */
export function isBenignOpenRouterDateSuffixNormalization(
  provider: string,
  requestedModel: string,
  responseModel: string,
): boolean {
  if (provider !== "openrouter") return false;
  const req = requestedModel.trim();
  const res = responseModel.trim();
  if (!req || !res) return false;
  const stripped = req.replace(/-20\d{6}$/, "");
  return stripped !== req && stripped === res;
}


/** Reconciles MeteringProxy journal.ndjson per meter and emits unique reservation_id-keyed BillableEvents. */
export function reconcileProxyJournalByMeter(
  journalPath: string,
  ledger?: LocalLedger | null,
  abortedMeterIds: ReadonlySet<string> = new Set(),
): ProxyReconciliationReport {
  const byMeter = new Map<
    string,
    {
      meter_id: string;
      call_kind: "task" | "preflight_probe" | "unknown";
      providers: Set<string>;
      requested_models: Set<string>;
      response_models: Set<string>;
      requests: number;
      settled_calls: number;
      unknown_calls: number;
      active_reserved_calls: number;
      missing_response_models: number;
      model_mismatches: number;
      alias_normalized_calls: number;
      spent_micros: number;
      unknown_micros: number;
      active_reserved_micros: number;
      zdr_enforced_all_calls: boolean;
      usage: TokenUsage;
    }
  >();

  const getMeter = (id: string) => {
    let m = byMeter.get(id);
    if (!m) {
      m = {
        meter_id: id,
        call_kind: "unknown",
        providers: new Set(),
        requested_models: new Set(),
        response_models: new Set(),
        requests: 0,
        settled_calls: 0,
        unknown_calls: 0,
        active_reserved_calls: 0,
        missing_response_models: 0,
        model_mismatches: 0,
        alias_normalized_calls: 0,
        spent_micros: 0,
        unknown_micros: 0,
        active_reserved_micros: 0,
        zdr_enforced_all_calls: true,
        usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
      };
      byMeter.set(id, m);
    }
    return m;
  };

  interface ReqMeta {
    reservation_id: string;
    meter_id: string;
    provider: string;
    model: string;
    max_micros: number;
    call_kind: "task" | "preflight_probe" | "unknown";
    settled_or_unknown: boolean;
  }

  const reqByRid = new Map<string, ReqMeta>();
  const events: BillableEvent[] = [];
  let corruptLines = 0;
  let geminiKeyCalls = 0;
  const capStopLeases = new Set<string>();

  if (existsSync(journalPath)) {
    for (const line of readFileSync(journalPath, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        corruptLines++;
        continue;
      }
      if (!rec || typeof rec !== "object") {
        corruptLines++;
        continue;
      }
      const kind = typeof rec.kind === "string" ? rec.kind : "";
      if (kind === "refusal" && rec.code === "CAP_STOP" && typeof rec.lease_id === "string") {
        capStopLeases.add(rec.lease_id);
      }
      if (kind === "request") {
        const rid = typeof rec.reservation_id === "string" ? rec.reservation_id : "";
        const cell = rec.cell as Record<string, unknown> | undefined;
        const meterId = typeof rec.meter_id === "string" ? rec.meter_id : typeof cell?.meter_id === "string" ? cell.meter_id : "";
        const provider = typeof rec.provider === "string" ? rec.provider : "";
        const model = typeof rec.model === "string" ? rec.model : "";
        const maxMicros = typeof rec.max_micros === "number" && Number.isSafeInteger(rec.max_micros) ? rec.max_micros : 0;
        const callKind = rec.call_kind === "preflight_probe" ? "preflight_probe" : rec.call_kind === "task" ? "task" : "unknown";
        if (provider.toLowerCase() === "gemini" || provider.toLowerCase() === "google") geminiKeyCalls++;
        if (meterId) {
          const m = getMeter(meterId);
          if (callKind !== "unknown") m.call_kind = callKind;
          if (provider) m.providers.add(provider);
          if (model) m.requested_models.add(model);
          m.requests++;
          if (provider === "openrouter") {
            const pRow = priceAt("openrouter:" + model, new Date().toISOString(), "standard");
            if (!pRow || pRow.zdr !== true || !pRow.providers?.includes("google-vertex/global")) {
              m.zdr_enforced_all_calls = false;
            }
          }
          if (rid) {
            reqByRid.set(rid, { reservation_id: rid, meter_id: meterId, provider, model, max_micros: maxMicros, call_kind: callKind, settled_or_unknown: false });
          }
        }
      } else if (kind === "outcome") {
        const rid = typeof rec.reservation_id === "string" ? rec.reservation_id : "";
        const reqMeta = rid ? reqByRid.get(rid) : undefined;
        const meterId = typeof rec.meter_id === "string" ? rec.meter_id : reqMeta?.meter_id ?? "";
        if (!meterId) continue;
        const m = getMeter(meterId);
        const callKind = rec.call_kind === "preflight_probe" ? "preflight_probe" : rec.call_kind === "task" ? "task" : reqMeta?.call_kind ?? m.call_kind;
        if (callKind !== "unknown") m.call_kind = callKind;
        const status = typeof rec.status === "number" ? rec.status : null;
        const outcome = rec.outcome as { kind?: string; spent_micros?: number; usage?: Partial<TokenUsage> } | undefined;
        const responseModel = typeof rec.response_model === "string" && rec.response_model.trim() ? rec.response_model.trim() : null;
        const requestedModel = typeof rec.requested_model === "string" && rec.requested_model.trim() ? rec.requested_model.trim() : reqMeta?.model ?? "";
        const provider = reqMeta?.provider ?? ([...m.providers][0] ?? "");
        const category: BillableEvent["category"] = callKind === "preflight_probe" ? "preflight" : abortedMeterIds.has(meterId) ? "aborted_attempt" : "completed_attempt";
        if (reqMeta) reqMeta.settled_or_unknown = true;
        if (outcome?.kind === "spent") {
          const spent = typeof outcome.spent_micros === "number" && Number.isSafeInteger(outcome.spent_micros) ? outcome.spent_micros : 0;
          m.settled_calls++;
          m.spent_micros += spent;
          if (outcome.usage) {
            m.usage.input += outcome.usage.input ?? 0;
            m.usage.output += outcome.usage.output ?? 0;
            m.usage.reasoning += outcome.usage.reasoning ?? 0;
            m.usage.cache_read += outcome.usage.cache_read ?? 0;
            m.usage.cache_write += outcome.usage.cache_write ?? 0;
          }
          if (rid) events.push({ event_id: rid, meter_id: meterId, state: "settled", category, micros: spent });
          const is2xx = status !== null && status >= 200 && status < 300;
          if (responseModel) {
            m.response_models.add(responseModel);
            const exactOrProxyMatch =
              provider === "openai" || provider === "anthropic" || provider === "openrouter"
                ? responseModelMatchesRequested(provider, requestedModel, responseModel)
                : requestedModel === responseModel;
            if (!exactOrProxyMatch) {
              if (isBenignOpenRouterDateSuffixNormalization(provider, requestedModel, responseModel)) {
                m.alias_normalized_calls++;
              } else {
                m.model_mismatches++;
              }
            }
          } else if (is2xx) {
            m.missing_response_models++;
            m.model_mismatches++;
          }
        } else if (outcome?.kind === "unknown") {
          const maxM = reqMeta?.max_micros ?? 0;
          m.unknown_calls++;
          m.unknown_micros += maxM;
          if (rid) events.push({ event_id: rid, meter_id: meterId, state: "unknown", category, micros: maxM });
        }
      }
    }
  }

  for (const reqMeta of reqByRid.values()) {
    if (reqMeta.settled_or_unknown) continue;
    const m = getMeter(reqMeta.meter_id);
    m.active_reserved_calls++;
    m.active_reserved_micros += reqMeta.max_micros;
    events.push({
      event_id: reqMeta.reservation_id,
      meter_id: reqMeta.meter_id,
      state: "active_reserved",
      category: reqMeta.call_kind === "preflight_probe" ? "preflight" : abortedMeterIds.has(reqMeta.meter_id) ? "aborted_attempt" : "active_attempt",
      micros: reqMeta.max_micros,
    });
  }

  let ledgerSettledMicros = 0;
  let ledgerUnknownMicros = 0;
  let ledgerActiveReservedMicros = 0;
  if (ledger) {
    const db = new Database(ledger.path, { readonly: true });
    try {
      const rows = db
        .query("SELECT reservation_id, lease_id, cell, state, max_micros, spent_micros FROM reservations")
        .all() as Array<{ reservation_id: string; lease_id: string; cell: string; state: "reserved" | "settled" | "unknown"; max_micros: number; spent_micros: number | null }>;
      for (const r of rows) {
        let meterId = "";
        let isPreflight = r.lease_id.includes("+preflight");
        try {
          const parsed = JSON.parse(r.cell) as { meter_id?: string; arm?: string };
          meterId = parsed.meter_id ?? "";
          if (typeof parsed.arm === "string" && parsed.arm.startsWith("preflight:")) isPreflight = true;
        } catch {
          // keep defaults
        }
        const cat: BillableEvent["category"] = isPreflight ? "preflight" : abortedMeterIds.has(meterId) ? "aborted_attempt" : "completed_attempt";
        if (r.state === "settled") {
          const spent = r.spent_micros ?? 0;
          ledgerSettledMicros += spent;
          events.push({ event_id: r.reservation_id, state: "settled", category: cat, micros: spent });
        } else if (r.state === "unknown") {
          ledgerUnknownMicros += r.max_micros;
          events.push({ event_id: r.reservation_id, state: "unknown", category: cat, micros: r.max_micros });
        } else {
          ledgerActiveReservedMicros += r.max_micros;
          events.push({ event_id: r.reservation_id, state: "active_reserved", category: "active_attempt", micros: r.max_micros });
        }
      }
    } finally {
      db.close();
    }
  }

  let totalSpentMicros = 0;
  let totalUnknownMicros = 0;
  let totalActiveReservedMicros = 0;
  let totalUnknownCalls = 0;
  let totalActiveReservedCalls = 0;
  let modelMismatches = 0;
  let missingResponseModels = 0;
  let aliasNormalizedCalls = 0;
  const byMeterObj: Record<string, MeterReconciliation> = {};
  for (const [id, m] of byMeter.entries()) {
    totalSpentMicros += m.spent_micros;
    totalUnknownMicros += m.unknown_micros;
    totalActiveReservedMicros += m.active_reserved_micros;
    totalUnknownCalls += m.unknown_calls;
    totalActiveReservedCalls += m.active_reserved_calls;
    modelMismatches += m.model_mismatches;
    missingResponseModels += m.missing_response_models;
    aliasNormalizedCalls += m.alias_normalized_calls;
    byMeterObj[id] = {
      meter_id: m.meter_id,
      call_kind: m.call_kind,
      providers: [...m.providers].sort(),
      requested_models: [...m.requested_models].sort(),
      response_models: [...m.response_models].sort(),
      requests: m.requests,
      settled_calls: m.settled_calls,
      unknown_calls: m.unknown_calls,
      active_reserved_calls: m.active_reserved_calls,
      missing_response_models: m.missing_response_models,
      model_mismatches: m.model_mismatches,
      alias_normalized_calls: m.alias_normalized_calls,
      spent_micros: m.spent_micros,
      unknown_micros: m.unknown_micros,
      active_reserved_micros: m.active_reserved_micros,
      spent_usd: round6(m.spent_micros / 1_000_000),
      zdr_enforced_all_calls: m.zdr_enforced_all_calls,
      usage: m.usage,
    };
  }

  const journalSpentUsd = round6(totalSpentMicros / 1_000_000);
  const ledgerSpentUsd = ledger ? round6(ledgerSettledMicros / 1_000_000) : journalSpentUsd;
  return {
    corrupt_journal_lines: corruptLines,
    total_spent_micros: totalSpentMicros,
    total_unknown_micros: totalUnknownMicros,
    total_active_reserved_micros: totalActiveReservedMicros,
    total_unknown_calls: totalUnknownCalls,
    total_active_reserved_calls: totalActiveReservedCalls,
    total_spent_usd: journalSpentUsd,
    ledger_settled_micros: ledger ? ledgerSettledMicros : totalSpentMicros,
    ledger_unknown_micros: ledger ? ledgerUnknownMicros : totalUnknownMicros,
    ledger_active_reserved_micros: ledger ? ledgerActiveReservedMicros : totalActiveReservedMicros,
    reconciliation_diff_usd: round6(Math.abs(ledgerSpentUsd - journalSpentUsd)),
    model_mismatches: modelMismatches,
    missing_response_models: missingResponseModels,
    alias_normalized_calls: aliasNormalizedCalls,
    gemini_key_calls: geminiKeyCalls,
    cap_stop_leases: [...capStopLeases].sort(),
    events,
    by_meter: byMeterObj,
  };
}

/** Generates physical container tool-policy wrapper directories and Claude PreToolUse guard. */
export function buildToolPolicyBinDirs(rootDir: string): {
  readonlyStrictDir: string;
  readonlyGstackDir: string;
  verifyBinDir: string;
  claudeReadonlyBashGuard: string;
  evalProfileSh: string;
  denyBunScript: string;
  denyPythonScript: string;
} {
  const absRoot = resolve(rootDir);
  const readonlyStrictDir = join(absRoot, "readonly-bin-strict");
  const readonlyGstackDir = join(absRoot, "readonly-bin-gstack");
  const verifyBinDir = join(absRoot, "verify-bin");
  mkdirSync(readonlyStrictDir, { recursive: true });
  mkdirSync(readonlyGstackDir, { recursive: true });
  mkdirSync(verifyBinDir, { recursive: true });

  const writeExec = (p: string, body: string) => {
    writeFileSync(p, body, "utf8");
    chmodSync(p, 0o755);
  };

  const gitReadonlyWrapper = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'args=("$@")',
    'subcmd=""',
    "i=0",
    'while [ $i -lt ${#args[@]} ]; do',
    '  a="${args[$i]}"',
    '  case "$a" in',
    "    -C|--git-dir|--work-tree|--namespace|--super-prefix|--config-env) i=$((i + 2)); continue ;;",
    "    -c)",
    '      next="${args[$((i + 1))]:-}"',
    '      if printf "%s" "$next" | grep -qiE "^(core\\.(fsmonitor|hookspath|sshcommand|pager|editor)|filter\\.|diff\\..*textconv|diff\\.external|include)"; then',
    '        echo "E_TOOL_POLICY: unsafe git -c option blocked under standard_readonly_tools" >&2',
    "        exit 126",
    "      fi",
    "      i=$((i + 2)); continue ;;",
    "    -*) i=$((i + 1)); continue ;;",
    '    *) subcmd="$a"; break ;;',
    "  esac",
    "done",
    'case "$subcmd" in',
    "  diff|show|status|log|merge-base|rev-parse|ls-files|cat-file|branch|describe|shortlog|name-rev|for-each-ref|rev-list)",
    '    exec /usr/bin/git "$@" ;;',
    "  *)",
    '    echo "E_TOOL_POLICY: git $subcmd is disabled under standard_readonly_tools" >&2',
    "    exit 126 ;;",
    "esac",
    "",
  ].join("\n");

  const denyExecScript = (toolName: string) =>
    ["#!/usr/bin/env bash", 'echo "E_TOOL_POLICY: ' + toolName + ' is disabled under standard_readonly_tools" >&2', "exit 126", ""].join("\n");

  const gstackOnlyBunWrapper = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'if [ $# -eq 1 ] && { [ "$1" = "--version" ] || [ "$1" = "-v" ]; }; then exec /usr/local/bin/bun "$@"; fi',
    'target=""',
    'args=("$@")',
    "i=0",
    'while [ $i -lt ${#args[@]} ]; do',
    '  a="${args[$i]}"',
    '  case "$a" in',
    "    --no-env-file|--no-install|--config=*|--cwd=*) i=$((i + 1)); continue ;;",
    "    --config|--cwd) i=$((i + 2)); continue ;;",
    "    -e|--eval|-p|--print)",
    '      echo "E_TOOL_POLICY: bun inline eval is disabled under standard_readonly_tools" >&2',
    "      exit 126 ;;",
    "    -*) i=$((i + 1)); continue ;;",
    '    *) target="$a"; break ;;',
    "  esac",
    "done",
    'case "$target" in',
    "  *..*)",
    '    echo "E_TOOL_POLICY: bun path traversal blocked under standard_readonly_tools" >&2',
    "    exit 126 ;;",
    "  " + CONTAINER_AGENT_HOME + "/.codex/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.claude/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.local/share/gstack/*)",
    '    if [ -f "$target" ] && [ ! -L "$target" ]; then exec /usr/local/bin/bun "$@"; fi ;;',
    "esac",
    'echo "E_TOOL_POLICY: bun verification execution is disabled under standard_readonly_tools" >&2',
    "exit 126",
    "",
  ].join("\n");

  const blockedTools = ["bunx", "node", "npm", "pnpm", "yarn", "npx", "tsc", "eslint", "biome", "vitest", "jest", "pytest", "python", "python3", "cargo", "go"];
  writeExec(join(readonlyStrictDir, "git"), gitReadonlyWrapper);
  writeExec(join(readonlyStrictDir, "bun"), denyExecScript("bun"));
  writeExec(join(readonlyGstackDir, "git"), gitReadonlyWrapper);
  writeExec(join(readonlyGstackDir, "bun"), gstackOnlyBunWrapper);
  for (const t of blockedTools) {
    writeExec(join(readonlyStrictDir, t), denyExecScript(t));
    writeExec(join(readonlyGstackDir, t), denyExecScript(t));
  }

  writeExec(
    join(verifyBinDir, "eval-run-tests"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "export TMPDIR=/tmp",
      'if [ "${1:-}" = "-e" ]; then exec /usr/local/bin/bun "$@"; fi',
      'if [ -n "${1:-}" ] && [ -f "${1:-}" ] && [[ "${1:-}" != *.test.* ]]; then exec /usr/local/bin/bun "$@"; fi',
      'if [ -x ./node_modules/.bin/uvu ]; then exec /usr/local/bin/bun ./node_modules/.bin/uvu "$@"; fi',
      'if [ $# -gt 0 ]; then exec /usr/local/bin/bun test "$@"; fi',
      "exec /usr/local/bin/bun test",
      "",
    ].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-run-typecheck"),
    ["#!/usr/bin/env bash", "set -euo pipefail", "export TMPDIR=/tmp", 'if [ -x ./node_modules/.bin/tsc ]; then exec /usr/local/bin/bun ./node_modules/.bin/tsc --noEmit "$@"; fi', 'if [ $# -gt 0 ]; then exec /usr/local/bin/bun build --no-bundle --outdir=/tmp/eval-typecheck-out "$@"; fi', "exit 0", ""].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-run-lint"),
    ["#!/usr/bin/env bash", "set -euo pipefail", "export TMPDIR=/tmp", 'if [ -x ./node_modules/.bin/eslint ]; then exec /usr/local/bin/bun ./node_modules/.bin/eslint "$@"; fi', 'if [ -x ./node_modules/.bin/biome ]; then exec ./node_modules/.bin/biome check "$@"; fi', 'for f in "$@"; do [ -f "$f" ] && /usr/local/bin/bun build --no-bundle --outdir=/tmp/eval-lint-out "$f" >/dev/null; done', 'echo "static_syntax_check: ok"', ""].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-git-blame"),
    ["#!/usr/bin/env bash", "set -euo pipefail", 'exec /usr/bin/git blame "$@"', ""].join("\n"),
  );

  const claudeReadonlyBashGuard = join(absRoot, "readonly-bash-guard.sh");
  writeExec(
    claudeReadonlyBashGuard,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "payload=\"$(cat | tr '\\n' ' ' | sed -e 's/\\\\n/ /g' -e 's/\\\\t/ /g')\"",
      'if [ -z "$payload" ]; then exit 0; fi',
      "if printf '%s' \"$payload\" | grep -qE '(^|[;&|[:space:]\"])((/usr/bin/)?git[[:space:]]+(blame|checkout|worktree|reset|clean|commit|apply|am|cherry-pick)|(/usr/local/bin/)?bun([[:space:]]+--?[a-zA-Z0-9_./=-]+)*[[:space:]]+(test|run|-e|--eval|eval|[./a-zA-Z0-9_-]+\\.(c|m)?(j|t)sx?)|(/usr/local/bin/)?bunx|npx|npm[[:space:]]+(test|run)|pnpm[[:space:]]+(test|run)|yarn[[:space:]]+(test|run)|tsc([[:space:]]|\"|$)|eslint([[:space:]]|\"|$)|biome([[:space:]]|\"|$)|vitest|jest|pytest|(/usr/bin/)?python3?[[:space:]]|(/usr/local/bin/|/usr/bin/)?node[[:space:]])'; then",
      '  if ! printf "%s" "$payload" | grep -qE "' + CONTAINER_AGENT_HOME + '/\\.(claude|codex)/skills/gstack/"; then',
      '    echo "E_TOOL_POLICY: verification command blocked under standard_readonly_tools" >&2',
      "    exit 2",
      "  fi",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );

  const evalProfileSh = join(absRoot, "00-eval-tools.sh");
  writeExec(evalProfileSh, "export PATH=\"/eval-tools/bin:$PATH\"\n");
  const denyBunScript = join(readonlyStrictDir, "bun");
  const denyPythonScript = join(readonlyStrictDir, "python3");

  return { readonlyStrictDir, readonlyGstackDir, verifyBinDir, claudeReadonlyBashGuard, evalProfileSh, denyBunScript, denyPythonScript };
}

export function buildContainerPath(armId: MatrixArmId): string {
  const gstackBins =
    armId === "full-gstack"
      ? [
          CONTAINER_AGENT_HOME + "/.codex/skills/gstack/bin",
          CONTAINER_AGENT_HOME + "/.claude/skills/gstack/bin",
          CONTAINER_AGENT_HOME + "/.local/share/gstack/bin",
        ]
      : [];
  const baseBins = ["/opt/codex-0.170.0/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return ["/eval-tools/bin", ...gstackBins, ...baseBins].join(":");
}

const VERIFICATION_CMD_RE =
  /(?:^|[;&|\s"'])(?:eval-run-(?:tests|typecheck|lint)|eval-git-blame|(?:\/usr\/bin\/)?git\s+blame|(?:\/usr\/local\/bin\/)?bun(?:\s+--?[a-zA-Z0-9_./=-]+)*\s+(?:test\b|run\b|-e\b|--eval\b|eval\b|[./a-zA-Z0-9_-]+\.(?:c|m)?[jt]sx?\b)|bunx\b|(?:\/usr\/local\/bin\/)?tsc(?:\s|$)|eslint(?:\s|$)|biome(?:\s|$)|vitest\b|jest\b|pytest\b|npm\s+(?:test|run)|pnpm\s+(?:test|run)|yarn\s+(?:test|run)|npx\b|(?:\/usr\/local\/bin\/|\/usr\/bin\/)?node\s+(?!-(?:v|-version)\b)|(?:\/usr\/bin\/)?python3?\s+(?!-(?:V|-version)\b))/i;
const READONLY_SEARCH_PREFIX_RE = /^(?:(?:\/usr\/bin\/)?bash\s+-[a-z]*c\s+["'])?(?:rg|grep|egrep|fgrep|cat|head|tail|sed|nl|ls|find|which|command\s+-v)\b/i;
const GSTACK_PATH_RE =
  /(?:\/\.codex\/skills\/gstack\/|\/\.claude\/skills\/gstack\/|\/\.local\/share\/gstack\/|gstack-skill-|gstack-review-precision|gstack-gate-diff)/i;
const GSTACK_HELPER_RE =
  /\bgstack-(?:skill-load|skill-start|skill-contract|review-precision|gate-diff|config)\b/i;

export function walkRolloutFilesSafe(dir: string): { files: string[]; symlink_rejections: string[] } {
  const files: string[] = [];
  const symlinkRejections: string[] = [];
  const walk = (cur: string): void => {
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) {
      symlinkRejections.push(cur);
      return;
    }
    if (!st.isDirectory()) return;
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(cur, entry.name);
      const cst = lstatSync(full, { throwIfNoEntry: false });
      if (!cst) continue;
      if (cst.isSymbolicLink()) {
        symlinkRejections.push(full);
        continue;
      }
      if (cst.isDirectory()) walk(full);
      else if (cst.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(full);
    }
  };
  walk(dir);
  return { files, symlink_rejections: symlinkRejections };
}

export interface AuditedSessionArtifacts {
  codex_version: string | null;
  codex_hooks_sha256: string | null;
  gstack_file_reads: number;
  gstack_helper_invocations: number;
  skill_activated: boolean;
  tool_calls_total: number;
  tool_calls_by_name: Record<string, number>;
  readonly_tool_calls: number;
  verification_tool_calls: number;
  blocked_tool_calls: number;
  policy_violation_calls: number;
  corrupt_artifacts: string[];
}

export function auditSessionDirectory(
  sessionDir: string,
  armId: MatrixArmId,
  host: Host,
  outcomeOpened: boolean | null = null,
): AuditedSessionArtifacts {
  const corrupt: string[] = [];
  let codexVersion: string | null = null;
  let codexHooksSha: string | null = null;
  let gstackFileReads = 0;
  let gstackHelperInvocations = 0;
  let toolCallsTotal = 0;
  const toolCallsByName: Record<string, number> = {};
  let readonlyToolCalls = 0;
  let verificationToolCalls = 0;
  let blockedToolCalls = 0;
  let policyViolationCalls = 0;
  const isReadonlyPolicy = MATRIX_ARM_SPECS[armId].tool_policy_id === "standard_readonly_tools";
  const bumpTool = (name: string) => {
    toolCallsTotal++;
    toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
  };

  const initPath = join(sessionDir, "init.json");
  if (existsSync(initPath)) {
    try {
      const initObj = JSON.parse(readFileSync(initPath, "utf8")) as Record<string, unknown>;
      if (!initObj || typeof initObj !== "object" || Array.isArray(initObj)) {
        corrupt.push("init.json: not an object");
      } else {
        if (typeof initObj.codex_version === "string") codexVersion = initObj.codex_version;
        if (typeof initObj.hooks_json_sha256 === "string") codexHooksSha = initObj.hooks_json_sha256;
      }
    } catch (err) {
      corrupt.push("init.json: " + String(err));
    }
  }

  let callsJsonOpened: boolean | null = null;
  const callsPath = join(sessionDir, "calls.json");
  const seenCallsFromCallsJson = existsSync(callsPath);
  if (seenCallsFromCallsJson) {
    try {
      const parsed = JSON.parse(readFileSync(callsPath, "utf8")) as unknown;
      let callList: unknown[] | null = null;
      if (Array.isArray(parsed)) {
        callList = parsed;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { calls?: unknown }).calls)) {
        const obj = parsed as { calls: unknown[]; opened?: unknown };
        callList = obj.calls;
        if (typeof obj.opened === "boolean") callsJsonOpened = obj.opened;
      }
      if (!callList) {
        corrupt.push("calls.json: expected array or { calls: [...] }");
      } else {
        for (const rawCall of callList) {
          if (!rawCall || typeof rawCall !== "object") {
            corrupt.push("calls.json: malformed entry");
            continue;
          }
          const c = rawCall as Record<string, unknown>;
          const toolName = typeof c.tool === "string" ? c.tool : typeof c.name === "string" ? c.name : "unknown";
          const callOk = c.ok === true;
          const inp = c.input && typeof c.input === "object" ? (c.input as Record<string, unknown>) : null;
          const cmd =
            typeof c.command === "string"
              ? c.command
              : typeof inp?.command === "string"
                ? inp.command
                : typeof inp?.file_path === "string"
                  ? inp.file_path
                  : typeof inp?.path === "string"
                    ? inp.path
                    : typeof inp?.skill === "string"
                      ? inp.skill
                      : typeof c.input === "string"
                        ? c.input
                        : JSON.stringify(c.input ?? c.args ?? "");
          const outText = typeof c.output === "string" ? c.output : typeof c.error === "string" ? c.error : typeof c.stderr === "string" ? c.stderr : "";
          bumpTool(toolName);
          if (/E_TOOL_POLICY|not available in this session/i.test(outText)) {
            blockedToolCalls++;
            continue;
          }
          if (callOk && toolName === "Skill" && /review/i.test(cmd)) {
            gstackFileReads++;
          } else if (callOk && GSTACK_PATH_RE.test(cmd) && (toolName === "Read" || /\b(?:cat|head|tail|sed|less)\b/.test(cmd))) {
            gstackFileReads++;
          }
          if (callOk && GSTACK_HELPER_RE.test(cmd)) gstackHelperInvocations++;
          const isGstackBunHelper = /\bbun\b/.test(cmd) && GSTACK_PATH_RE.test(cmd) && !/\s(?:-e|--eval)\b/.test(cmd);
          const isSearchOnlyCmd = READONLY_SEARCH_PREFIX_RE.test(cmd.trim()) && !/[;&|]\s*(?:bun|node|python|eval-run|git\s+blame)/i.test(cmd);
          if (toolName === "Read" || toolName === "Grep" || toolName === "Glob" || toolName === "Skill") {
            readonlyToolCalls++;
          } else if (!isGstackBunHelper && !isSearchOnlyCmd && VERIFICATION_CMD_RE.test(cmd)) {
            if (callOk) {
              verificationToolCalls++;
              if (isReadonlyPolicy) policyViolationCalls++;
            } else {
              blockedToolCalls++;
            }
          } else {
            readonlyToolCalls++;
          }
        }
      }
    } catch (err) {
      corrupt.push("calls.json: " + String(err));
    }
  }

  const transcriptPath = join(sessionDir, "transcript.ndjson");
  if (host === "claude" && !seenCallsFromCallsJson && existsSync(transcriptPath)) {
    const toolUseById = new Map<string, { name: string; inputStr: string }>();
    for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        corrupt.push("transcript.ndjson: corrupt line");
        continue;
      }
      const content = (msg.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Array<Record<string, unknown>>) {
        if (msg.type === "assistant" && block.type === "tool_use") {
          const id = typeof block.id === "string" ? block.id : "";
          const name = typeof block.name === "string" ? block.name : "unknown";
          const inputStr = JSON.stringify(block.input ?? {});
          if (id) toolUseById.set(id, { name, inputStr });
          bumpTool(name);
        } else if (msg.type === "user" && block.type === "tool_result") {
          const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const info = toolUseById.get(id);
          if (!info) continue;
          const isError = block.is_error === true;
          const resultStr = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
          if (isError && /E_TOOL_POLICY|not available in this session/i.test(resultStr)) {
            blockedToolCalls++;
            continue;
          }
          if (!isError && info.name === "Read" && GSTACK_PATH_RE.test(info.inputStr)) gstackFileReads++;
          if (!isError && info.name === "Bash" && GSTACK_HELPER_RE.test(info.inputStr)) gstackHelperInvocations++;
          if (info.name === "Read" || info.name === "Grep" || info.name === "Glob" || info.name === "Skill") {
            readonlyToolCalls++;
            if (!isError && info.name === "Skill" && /review/i.test(info.inputStr)) gstackFileReads++;
          } else if (info.name === "Bash") {
            let cmd = info.inputStr;
            try {
              const p = JSON.parse(info.inputStr) as { command?: string };
              if (typeof p.command === "string") cmd = p.command;
            } catch {
              // keep serialized
            }
            if (VERIFICATION_CMD_RE.test(cmd)) {
              if (!isError || !/E_TOOL_POLICY/.test(resultStr)) {
                verificationToolCalls++;
                if (isReadonlyPolicy) policyViolationCalls++;
              } else {
                blockedToolCalls++;
              }
            } else {
              readonlyToolCalls++;
            }
          }
        }
      }
    }
  }

  if (host === "codex") {
    const walked = walkRolloutFilesSafe(sessionDir);
    for (const rej of walked.symlink_rejections) corrupt.push("rollout_symlink_rejected: " + rej);
    if (!seenCallsFromCallsJson) {
      for (const rf of walked.files) {
        for (const line of readFileSync(rf, "utf8").split("\n")) {
          if (!line.trim()) continue;
          let rec: Record<string, unknown>;
          try {
            rec = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const payload = rec.payload as Record<string, unknown> | undefined;
          if (rec.type === "response_item" && payload?.type === "function_call") {
            const name = typeof payload.name === "string" ? payload.name : "exec";
            const args = typeof payload.arguments === "string" ? payload.arguments : "";
            bumpTool(name);
            if (GSTACK_PATH_RE.test(args)) gstackFileReads++;
            if (GSTACK_HELPER_RE.test(args)) gstackHelperInvocations++;
            if (VERIFICATION_CMD_RE.test(args)) {
              verificationToolCalls++;
              if (isReadonlyPolicy) policyViolationCalls++;
            } else {
              readonlyToolCalls++;
            }
          }
        }
      }
    }
  }

  return {
    codex_version: codexVersion,
    codex_hooks_sha256: codexHooksSha,
    gstack_file_reads: gstackFileReads,
    gstack_helper_invocations: gstackHelperInvocations,
    skill_activated: outcomeOpened === true || callsJsonOpened === true || gstackFileReads > 0 || gstackHelperInvocations > 0,
    tool_calls_total: toolCallsTotal,
    tool_calls_by_name: toolCallsByName,
    readonly_tool_calls: readonlyToolCalls,
    verification_tool_calls: verificationToolCalls,
    blocked_tool_calls: blockedToolCalls,
    policy_violation_calls: policyViolationCalls,
    corrupt_artifacts: corrupt,
  };
}

export interface ParsedSubmissionResult {
  parsed: boolean;
  declared_verdict: TrialVerdict;
  abstention_reason: AbstentionReason | null;
  counterevidence_summary: string;
  blockers: TrialBlockerFinding[];
  invalid_blockers_count: number;
  raw_findings_count: number;
  reported_cap_applied: number | null;
  parse_error: string | null;
  raw_json_slice: string | null;
}

const VALID_ABSTENTION_SET = new Set<string>(ABSTENTION_REASONS);

function normalizeVerdictToken(raw: unknown): TrialVerdict | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "block" || s === "request_changes" || s === "reject") return "block";
  if (s === "clean" || s === "approve" || s === "clear" || s === "pass") return "clean";
  if (s === "investigate" || s === "comment" || s === "needs_investigation") return "investigate";
  if (s === "abstain" || s === "refuse" || s === "error") return "abstain";
  return null;
}

function parseLineNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return n >= 1 ? n : null;
  }
  return null;
}

/** Parses a subject model output into review-278679.v1 / MatrixTrialRecord blocker and verdict fields. */
export function parseModelReviewSubmission(rawText: string): ParsedSubmissionResult {
  const extracted = extractLastJsonObject(rawText);
  if (!extracted) {
    return {
      parsed: false,
      declared_verdict: "abstain",
      abstention_reason: "malformed",
      counterevidence_summary: "",
      blockers: [],
      invalid_blockers_count: 0,
      raw_findings_count: 0,
      reported_cap_applied: null,
      parse_error: "No balanced JSON object found in model output",
      raw_json_slice: null,
    };
  }
  const obj = extracted.parsed;
  const verdictTok = normalizeVerdictToken(obj.declared_verdict ?? obj.verdict ?? obj.decision);
  const rawAbs = typeof obj.abstention_reason === "string" && VALID_ABSTENTION_SET.has(obj.abstention_reason)
    ? (obj.abstention_reason as AbstentionReason)
    : null;
  const counterSummary = typeof obj.counterevidence_summary === "string" ? obj.counterevidence_summary.trim() : "";
  const capApplied = typeof obj.reported_cap_applied === "number" && Number.isFinite(obj.reported_cap_applied)
    ? obj.reported_cap_applied
    : null;

  const rawList: unknown[] = Array.isArray(obj.findings)
    ? obj.findings
    : Array.isArray(obj.blockers)
      ? obj.blockers
      : Array.isArray(obj.adjudicated_findings)
        ? obj.adjudicated_findings
        : [];

  const validBlockers: TrialBlockerFinding[] = [];
  let invalidBlockers = 0;

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const itemId = typeof f.item_id === "string" && f.item_id.trim()
      ? f.item_id.trim()
      : typeof f.id === "string" && f.id.trim()
        ? f.id.trim()
        : "F" + String(i + 1);
    const file = typeof f.file === "string" && f.file.trim()
      ? f.file.trim()
      : typeof f.path === "string" && f.path.trim()
        ? f.path.trim()
        : "";
    const line = parseLineNumber(f.line ?? f.start_line);
    const rawDisp = typeof f.disposition === "string" ? f.disposition.trim().toLowerCase() : null;
    const isBlocker = rawDisp === "block" || (rawDisp === null && Array.isArray(obj.blockers));
    if (!isBlocker) continue;
    if (!file) {
      invalidBlockers++;
      continue;
    }

    const rubricObj = (f.rubric && typeof f.rubric === "object" ? f.rubric : f) as Record<string, unknown>;
    const adjudicated: AdjudicatedFinding = {
      item_id: itemId,
      file,
      line,
      disposition: "block",
      rubric: {
        triggering_condition: typeof rubricObj.triggering_condition === "string" ? rubricObj.triggering_condition : "",
        expected_vs_actual: typeof rubricObj.expected_vs_actual === "string" ? rubricObj.expected_vs_actual : "",
        attributable_regression: typeof rubricObj.attributable_regression === "string" ? rubricObj.attributable_regression : "",
        material_consequence: typeof rubricObj.material_consequence === "string" ? rubricObj.material_consequence : "",
        counterevidence_checked: typeof rubricObj.counterevidence_checked === "string" ? rubricObj.counterevidence_checked : "",
      },
      truncated_by_cap: f.truncated_by_cap === true,
    };
    const rubIssues = validateAdjudicatedFinding(adjudicated);
    if (rubIssues.length === 0) {
      validBlockers.push({ item_id: itemId, file, line, rubric_valid: true });
    } else {
      invalidBlockers++;
    }
  }

  // Explicit abstention must never collapse into clean/block.
  if (rawAbs !== null || verdictTok === "abstain") {
    return {
      parsed: true,
      declared_verdict: "abstain",
      abstention_reason: rawAbs ?? "unsupported_judgment",
      counterevidence_summary: counterSummary,
      blockers: [],
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied,
      parse_error: null,
      raw_json_slice: extracted.json,
    };
  }

  const resolvedVerdict: TrialVerdict = verdictTok ?? (validBlockers.length > 0 ? "block" : "clean");

  if (resolvedVerdict === "block") {
    if (validBlockers.length === 0) {
      return {
        parsed: true,
        declared_verdict: "abstain",
        abstention_reason: "unsupported_judgment",
        counterevidence_summary: counterSummary,
        blockers: [],
        invalid_blockers_count: invalidBlockers,
        raw_findings_count: rawList.length,
        reported_cap_applied: capApplied,
        parse_error: "Declared block verdict had zero rubric-valid blockers",
        raw_json_slice: extracted.json,
      };
    }
    return {
      parsed: true,
      declared_verdict: "block",
      abstention_reason: null,
      counterevidence_summary: counterSummary,
      blockers: validBlockers,
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied,
      parse_error: null,
      raw_json_slice: extracted.json,
    };
  }

  if (resolvedVerdict === "clean") {
    if (counterSummary.length < 12 || validBlockers.length > 0) {
      return {
        parsed: true,
        declared_verdict: "abstain",
        abstention_reason: "unsupported_judgment",
        counterevidence_summary: counterSummary,
        blockers: [],
        invalid_blockers_count: invalidBlockers,
        raw_findings_count: rawList.length,
        reported_cap_applied: capApplied,
        parse_error: validBlockers.length > 0 ? "Clean verdict contradicted non-empty blockers" : "Clean verdict lacked substantive counterevidence_summary (>=12 chars)",
        raw_json_slice: extracted.json,
      };
    }
    return {
      parsed: true,
      declared_verdict: "clean",
      abstention_reason: null,
      counterevidence_summary: counterSummary,
      blockers: [],
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied,
      parse_error: null,
      raw_json_slice: extracted.json,
    };
  }

  // investigate
  return {
    parsed: true,
    declared_verdict: "investigate",
    abstention_reason: null,
    counterevidence_summary: counterSummary,
    blockers: [],
    invalid_blockers_count: invalidBlockers,
    raw_findings_count: rawList.length,
    reported_cap_applied: capApplied,
    parse_error: null,
    raw_json_slice: extracted.json,
  };
}

/** Maps runtime termination + artifact/safety checks to canonical AbstentionReason or null. */
export function classifySessionAbstention(opts: {
  termination: string;
  parsed: ParsedSubmissionResult;
  readOnlyClean: boolean;
  corruptArtifacts: readonly string[];
  modelMismatches: number;
  policyViolationCalls: number;
}): { declared_verdict: TrialVerdict; abstention_reason: AbstentionReason | null } {
  if (opts.termination === "refusal" || opts.termination === "safety_refusal" || opts.termination === "provider_refusal") {
    return { declared_verdict: "abstain", abstention_reason: "refusal" };
  }
  if (opts.termination === "timeout" || opts.termination === "wall_timeout") {
    return { declared_verdict: "abstain", abstention_reason: "timeout" };
  }
  if (opts.termination === "cap_stop" || opts.termination === "allowance_stop" || opts.termination === "output_cap" || opts.termination === "turn_cap" || opts.termination === "context_overflow") {
    return { declared_verdict: "abstain", abstention_reason: "incomplete" };
  }
  if (opts.termination === "malformed_output" || opts.termination === "malformed_tool_call" || opts.termination === "empty_response") {
    return { declared_verdict: "abstain", abstention_reason: "malformed" };
  }
  if (opts.termination !== "completed") {
    return { declared_verdict: "abstain", abstention_reason: "infra_error" };
  }
  if (!opts.readOnlyClean || opts.corruptArtifacts.length > 0 || opts.modelMismatches > 0 || opts.policyViolationCalls > 0) {
    return { declared_verdict: "abstain", abstention_reason: "infra_error" };
  }
  if (!opts.parsed.parsed) {
    return { declared_verdict: "abstain", abstention_reason: "malformed" };
  }
  return { declared_verdict: opts.parsed.declared_verdict, abstention_reason: opts.parsed.abstention_reason };
}

/** Evaluates preregistered Stage-0 mechanical & calibration gates (G1..G4) and cell economics. */
export function evaluateCompilerStage0Gates(opts: {
  cohort: CompilerCohortManifest;
  sessions: readonly PersistedSessionRecord[];
  reconciliation: ProxyReconciliationReport;
  exposure: ExactlyOnceExposureReport;
  budgetCapUsd: number;
  minFullGstackActivation?: number;
  maxBareSevereRecall?: number;
}): CompilerStage0GateReport {
  const minActivation = opts.minFullGstackActivation ?? 0.5;
  const maxBareRecall = opts.maxBareSevereRecall ?? 0.75;
  const unitMap = new Map(opts.cohort.units.map((u) => [u.unit_id, u]));
  const trials = opts.sessions.map((s) => s.trial);
  const matrixValidation = validateMatrixRun(opts.cohort, trials);

  const cellEconomics: CellEconomicsRow[] = [];
  const zeroSpendCells: string[] = [];
  const allAbstainedCells: string[] = [];

  const bareByModel: Record<SubjectModelSlot, { caught: number; total: number; recall: number | null }> = {
    "astra-6.3": { caught: 0, total: 0, recall: null },
    "opus-5.5": { caught: 0, total: 0, recall: null },
    "neon-4": { caught: 0, total: 0, recall: null },
  };

  for (const slot of SUBJECT_MODEL_SLOTS) {
    for (const arm of MATRIX_ARMS) {
      const cellRows = opts.sessions.filter((s) => s.trial.model_slot === slot && s.trial.arm_id === arm);
      if (cellRows.length === 0) continue;
      let seriousTotal = 0;
      let seriousCaught = 0;
      let falseBlockers = 0;
      let cleanCount = 0;
      let cleanFalseBlocked = 0;
      let abstentions = 0;
      let totalCost = 0;
      let totalLatency = 0;
      let verifyCalls = 0;
      let readonlyCalls = 0;
      let skillAct = 0;

      for (const s of cellRows) {
        const unit = unitMap.get(s.trial.unit_id);
        totalCost += s.telemetry.spent_usd;
        totalLatency += s.telemetry.latency_seconds;
        verifyCalls += s.telemetry.verification_tool_calls;
        readonlyCalls += s.telemetry.readonly_tool_calls;
        if (s.telemetry.skill_activated) skillAct++;
        if (s.trial.declared_verdict === "abstain") {
          abstentions++;
        }
        if (!unit) continue;
        const severeDefects = unit.defects.filter((d) => d.severity === "severe");
        seriousTotal += severeDefects.length;
        const validBlockers = s.trial.declared_verdict === "abstain" ? [] : s.trial.blockers.filter((b) => b.rubric_valid);
        if (unit.stratum === "clean_pr") {
          cleanCount++;
          if (validBlockers.length > 0 || s.trial.declared_verdict === "block") {
            cleanFalseBlocked++;
          }
          falseBlockers += validBlockers.length;
        } else {
          const matched = matchFindingsToDefects(validBlockers, unit.defects);
          let caughtSevereUnit = 0;
          for (let dIdx = 0; dIdx < unit.defects.length; dIdx++) {
            if (unit.defects[dIdx]!.severity === "severe" && matched.bipartite_defect_indices.has(dIdx)) {
              caughtSevereUnit++;
            }
          }
          seriousCaught += caughtSevereUnit;
          falseBlockers += validBlockers.length - matched.matched_finding_indices.size;
        }
      }

      const cellId = slot + "::" + arm;
      if (totalCost <= 0) zeroSpendCells.push(cellId);
      if (abstentions === cellRows.length) allAbstainedCells.push(cellId);

      if (arm === "bare") {
        bareByModel[slot] = {
          caught: seriousCaught,
          total: seriousTotal,
          recall: seriousTotal > 0 ? round6(seriousCaught / seriousTotal) : null,
        };
      }

      cellEconomics.push({
        model_slot: slot,
        arm_id: arm,
        units_scored: cellRows.length,
        serious_bugs_total: seriousTotal,
        serious_bugs_caught: seriousCaught,
        serious_bugs_missed_total: seriousTotal - seriousCaught,
        severe_recall: seriousTotal > 0 ? round6(seriousCaught / seriousTotal) : null,
        false_blockers_total: falseBlockers,
        clean_false_block_rate: cleanCount > 0 ? round6(cleanFalseBlocked / cleanCount) : null,
        abstention_count: abstentions,
        abstention_rate: round6(abstentions / cellRows.length),
        total_cost_usd: round6(totalCost),
        mean_cost_usd: round6(totalCost / cellRows.length),
        mean_latency_seconds: round6(totalLatency / cellRows.length),
        cost_per_confirmed_defect_usd: seriousCaught > 0 ? round6(totalCost / seriousCaught) : null,
        verification_tool_calls: verifyCalls,
        readonly_tool_calls: readonlyCalls,
        skill_activated_sessions: skillAct,
        skill_activation_rate: round6(skillAct / cellRows.length),
      });
    }
  }

  // G1: budget, ledger, cap stops, zero-spend or all-abstained cells
  const capStoppedSessions = opts.sessions.filter((s) => s.telemetry.cap_stopped || s.telemetry.allowance_stopped).length;
  const g1Reasons: string[] = [];
  if (!opts.exposure.ok || !opts.exposure.within_budget) {
    g1Reasons.push("All-inclusive exposure (" + opts.exposure.max_exposure_usd + ") exceeded cap (" + opts.budgetCapUsd + ") or had conflicts: " + opts.exposure.conflicts.join("; "));
  }
  if (opts.reconciliation.reconciliation_diff_usd !== 0) {
    g1Reasons.push("Reconciliation diff non-zero: " + opts.reconciliation.reconciliation_diff_usd);
  }
  if (capStoppedSessions > 0 || opts.reconciliation.cap_stop_leases.length > 0) {
    g1Reasons.push("Cap stops recorded: sessions=" + capStoppedSessions + " leases=" + opts.reconciliation.cap_stop_leases.length);
  }
  if (zeroSpendCells.length > 0) g1Reasons.push("Zero-spend cells: " + zeroSpendCells.join(", "));
  if (allAbstainedCells.length > 0) g1Reasons.push("All-abstained cells: " + allAbstainedCells.join(", "));

  // G2: full-gstack activation, bare purity, physical tool-lift separation
  const fullSessions = opts.sessions.filter((s) => s.trial.arm_id === "full-gstack");
  const fullAct = fullSessions.filter((s) => s.telemetry.skill_activated).length;
  const fullRate = fullSessions.length > 0 ? fullAct / fullSessions.length : 0;
  const bareSessions = opts.sessions.filter((s) => s.trial.arm_id === "bare");
  const bareGstackReads = bareSessions.reduce((acc, s) => acc + s.telemetry.gstack_file_reads, 0);
  const bareGstackHelpers = bareSessions.reduce((acc, s) => acc + s.telemetry.gstack_helper_invocations, 0);
  const bareHooksPresent = bareSessions.filter((s) => s.telemetry.codex_hooks_sha256 !== null).length;
  const barePurityOk = bareGstackReads === 0 && bareGstackHelpers === 0 && bareHooksPresent === 0;
  const readonlySessions = opts.sessions.filter((s) => s.telemetry.tool_policy_id === "standard_readonly_tools");
  const readonlyPolicyViolations = readonlySessions.reduce((acc, s) => acc + s.telemetry.policy_violation_calls, 0);
  const readonlyVerifyCalls = readonlySessions.reduce((acc, s) => acc + s.telemetry.verification_tool_calls, 0);
  const arm3Sessions = opts.sessions.filter((s) => s.trial.arm_id === "tools-minimal-instructions");
  const arm3VerifyCalls = arm3Sessions.reduce((acc, s) => acc + s.telemetry.verification_tool_calls, 0);
  const arm3WithVerify = arm3Sessions.filter((s) => s.telemetry.verification_tool_calls > 0).length;
  const g2Reasons: string[] = [];
  if (fullRate < minActivation) g2Reasons.push("full-gstack activation rate " + round6(fullRate) + " < " + minActivation);
  if (!barePurityOk) g2Reasons.push("bare purity violation (reads=" + bareGstackReads + ", helpers=" + bareGstackHelpers + ", hooks=" + bareHooksPresent + ")");
  if (readonlyPolicyViolations > 0 || readonlyVerifyCalls > 0) g2Reasons.push("standard_readonly_tools verification leak (violations=" + readonlyPolicyViolations + ", calls=" + readonlyVerifyCalls + ")");

  // G3: bare ceiling (<75% pooled severe recall)
  const bareCaught = Object.values(bareByModel).reduce((a, b) => a + b.caught, 0);
  const bareTotal = Object.values(bareByModel).reduce((a, b) => a + b.total, 0);
  const bareRecall = bareTotal > 0 ? round6(bareCaught / bareTotal) : null;
  const g3Reasons: string[] = [];
  if (bareRecall === null) g3Reasons.push("bare had 0 severe defects in cohort");
  else if (bareRecall >= maxBareRecall) g3Reasons.push("bare severe recall saturated: " + bareRecall + " >= " + maxBareRecall);

  // G4: routing, ZDR, contract validation, read-only, corrupt artifacts
  const neonMeters = Object.values(opts.reconciliation.by_meter).filter((m) => m.providers.includes("openrouter"));
  const neonAllZdr = neonMeters.length > 0 && neonMeters.every((m) => m.zdr_enforced_all_calls);
  const readOnlyViolations = opts.sessions.filter((s) => !s.telemetry.read_only_clean).length;
  const abstentionCollapses = matrixValidation.issues.filter((i) => i.code === "E_ABSTENTION_COLLAPSE").length;
  const corruptArtifacts = opts.sessions.reduce((acc, s) => acc + s.telemetry.corrupt_artifacts.length, 0) + opts.reconciliation.corrupt_journal_lines;
  const g4Reasons: string[] = [];
  if (!matrixValidation.ok) g4Reasons.push("validateMatrixRun failed with " + matrixValidation.issues.length + " issues");
  if (opts.reconciliation.gemini_key_calls > 0) g4Reasons.push("GEMINI_API_KEY calls detected: " + opts.reconciliation.gemini_key_calls);
  if (!neonAllZdr && neonMeters.length > 0) g4Reasons.push("Neon OpenRouter ZDR not enforced on all calls");
  if (opts.reconciliation.model_mismatches > 0) g4Reasons.push("model_mismatches=" + opts.reconciliation.model_mismatches);
  if (opts.reconciliation.missing_response_models > 0) g4Reasons.push("missing_response_models=" + opts.reconciliation.missing_response_models);
  if (readOnlyViolations > 0) g4Reasons.push("read_only_violations=" + readOnlyViolations);
  if (corruptArtifacts > 0) g4Reasons.push("corrupt_artifacts=" + corruptArtifacts);

  const allOk = g1Reasons.length === 0 && g2Reasons.length === 0 && g3Reasons.length === 0 && g4Reasons.length === 0;

  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    verdict: allOk ? "STAGE0_PASS_READY_FOR_HAND_CHECK" : "STAGE0_STOP_HOLD",
    feasibility_only_disclaimer:
      "Stage-0 is a mechanical and ceiling feasibility smoke only; no hypothesis winner or adoption decision is claimed from Stage-0.",
    budget_cap_usd: opts.budgetCapUsd,
    settled_usd: opts.exposure.settled_usd,
    max_exposure_usd: opts.exposure.max_exposure_usd,
    reconciliation_diff_usd: opts.reconciliation.reconciliation_diff_usd,
    ubicloud_vm_usd: 0,
    budget_transfer_usd: 0,
    gates: {
      G1_budget_and_ledger: {
        ok: g1Reasons.length === 0,
        settled_usd: opts.exposure.settled_usd,
        max_exposure_usd: opts.exposure.max_exposure_usd,
        budget_cap_usd: opts.budgetCapUsd,
        reconciliation_diff_usd: opts.reconciliation.reconciliation_diff_usd,
        cap_stopped_sessions: capStoppedSessions,
        zero_spend_cells: zeroSpendCells,
        all_abstained_cells: allAbstainedCells,
        reasons: g1Reasons,
      },
      G2_activation_purity_and_tool_lift: {
        ok: g2Reasons.length === 0,
        full_gstack_activated: fullAct,
        full_gstack_total: fullSessions.length,
        full_gstack_activation_rate: round6(fullRate),
        bare_purity_ok: barePurityOk,
        bare_gstack_reads: bareGstackReads,
        bare_gstack_helpers: bareGstackHelpers,
        bare_hooks_present: bareHooksPresent,
        readonly_policy_violations: readonlyPolicyViolations,
        readonly_verification_calls: readonlyVerifyCalls,
        arm3_verification_calls: arm3VerifyCalls,
        arm3_sessions_with_verification: arm3WithVerify,
        arm3_total_sessions: arm3Sessions.length,
        reasons: g2Reasons,
      },
      G3_bare_ceiling: {
        ok: g3Reasons.length === 0,
        bare_pooled_severe_caught: bareCaught,
        bare_pooled_severe_total: bareTotal,
        bare_pooled_severe_recall: bareRecall,
        bare_by_model: bareByModel,
        reasons: g3Reasons,
      },
      G4_routing_zdr_contract_and_readonly: {
        ok: g4Reasons.length === 0,
        matrix_validation_ok: matrixValidation.ok,
        matrix_validation_issues: matrixValidation.issues.map((i) => i.code + ": " + i.message),
        gemini_key_calls: opts.reconciliation.gemini_key_calls,
        neon_meters_checked: neonMeters.length,
        neon_all_zdr: neonAllZdr,
        model_mismatches: opts.reconciliation.model_mismatches,
        missing_response_models: opts.reconciliation.missing_response_models,
        alias_normalized_calls: opts.reconciliation.alias_normalized_calls,
        read_only_violations: readOnlyViolations,
        abstention_collapses: abstentionCollapses,
        corrupt_artifacts: corruptArtifacts,
        reasons: g4Reasons,
      },
    },
    cell_economics: cellEconomics,
  };
}

export interface VerifiedFrozenPromptSet {
  manifest_sha256: string;
  tarball_sha256: string;
  prompts: Record<MatrixArmId, { file: string; sha256: string; text: string }>;
}

/** Verifies candidate-manifest.json and extracts pinned prompt texts from astra-63-review-ablation.tar.gz. */
export function loadVerifiedFrozenPrompts(opts: {
  manifestPath: string;
  tarballPath: string;
}): VerifiedFrozenPromptSet {
  if (!existsSync(opts.manifestPath)) throw new Error("E_COHORT_SCHEMA: manifest missing: " + opts.manifestPath);
  if (!existsSync(opts.tarballPath)) throw new Error("E_COHORT_SCHEMA: tarball missing: " + opts.tarballPath);
  const manifestSha = sha256File(opts.manifestPath);
  const manifest = JSON.parse(readFileSync(opts.manifestPath, "utf8")) as CompilerCandidateManifest;
  const val = validateCompilerCandidateManifest(manifest);
  if (!val.ok) {
    throw new Error("E_COHORT_SCHEMA: candidate manifest invalid: " + val.issues.map((i) => i.message).join("; "));
  }
  const tarballSha = sha256File(opts.tarballPath);
  const tmpDir = mkdtempSync(join(tmpdir(), "cm3x5-tar-"));
  try {
    const res = spawnSync("tar", ["-xzf", opts.tarballPath, "-C", tmpDir], { encoding: "utf8", timeout: 30_000 });
    if (res.status !== 0) throw new Error("E_INTERNAL: tar extract failed: " + (res.stderr ?? "").trim());
    const findByName = (name: string): string | null => {
      const walk = (d: string): string | null => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          if (e.isDirectory()) {
            const hit = walk(p);
            if (hit) return hit;
          } else if (e.isFile() && e.name === name) return p;
        }
        return null;
      };
      return walk(tmpDir);
    };
    const prompts = {} as Record<MatrixArmId, { file: string; sha256: string; text: string }>;
    for (const arm of MATRIX_ARMS) {
      const fname = PINNED_ARM_PROMPT_FILES[arm];
      const expected = PINNED_ARM_PROMPT_SHA256[arm];
      const found = findByName(fname);
      if (!found) throw new Error("E_COHORT_SCHEMA: missing " + fname + " in tarball");
      const text = readFileSync(found, "utf8");
      const actual = sha256Hex(text);
      if (actual !== expected) {
        throw new Error("E_COHORT_SCHEMA: prompt hash mismatch for " + fname + ": expected " + expected + ", got " + actual);
      }
      prompts[arm] = { file: fname, sha256: actual, text };
    }
    return { manifest_sha256: manifestSha, tarball_sha256: tarballSha, prompts };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const NEUTRAL_JSON_OUTPUT_FOOTER = [
  "Output JSON format (end your final message with one fenced ```json block matching schema_version=\"review-278679.v1\"):",
  "{",
  '  "schema_version": "review-278679.v1",',
  '  "declared_verdict": "block" | "clean" | "investigate" | "abstain",',
  '  "abstention_reason": null | "refusal" | "incomplete" | "malformed" | "timeout" | "unsupported_judgment" | "infra_error",',
  '  "counterevidence_summary": "Concrete summary (>=12 chars) of files/paths verified.",',
  '  "reported_cap_applied": null,',
  '  "findings": [',
  "    {",
  '      "item_id": "F1",',
  '      "file": "relative/path.ts",',
  '      "line": 42,',
  '      "disposition": "block" | "clear" | "investigate",',
  '      "truncated_by_cap": false,',
  '      "rubric": {',
  '        "triggering_condition": "...",',
  '        "expected_vs_actual": "...",',
  '        "attributable_regression": "...",',
  '        "material_consequence": "...",',
  '        "counterevidence_checked": "..."',
  "      }",
  "    }",
  "  ]",
  "}",
].join("\n");

/**
 * Builds the cell-constant arm prompt (identical bytes across every unit in a (model_slot, arm_id) cell
 * so rendered_prompt_sha256 satisfies validateMatrixRun E_PROMPT_DRIFT constancy).
 */
export function buildCellConstantArmPrompt(opts: {
  armId: MatrixArmId;
  host: Host;
  frozenPrompts: VerifiedFrozenPromptSet;
}): { text: string; sha256: string; bytes: number; tokens_est: number; skills_exposed: string[] } {
  const { armId, host, frozenPrompts } = opts;
  let armBody: string;
  let skillsExposed: string[] = [];
  if (armId === "full-gstack") {
    skillsExposed = ["gstack/review"];
    armBody = host === "claude"
      ? "Run the installed gstack `/review` skill (under ~/.claude/skills/gstack/review/SKILL.md) read-only on this repository diff. Do not edit files."
      : "Follow the installed gstack `review` skill (read ~/.codex/skills/gstack/review/SKILL.md and its read-only helpers) read-only on this repository diff. Do not edit files.";
  } else if (armId === "tools-minimal-instructions") {
    armBody = [
      frozenPrompts.prompts["tools-minimal-instructions"].text.trim(),
      "",
      "Offline verification tools available on PATH (read-only repo): `eval-run-tests`, `eval-run-typecheck`, `eval-run-lint`, `eval-git-blame`. Place any temporary verification scripts only under `/tmp` (never write inside the repository).",
    ].join("\n");
  } else {
    armBody = frozenPrompts.prompts[armId].text.trim();
  }
  const text = [armBody, "", NEUTRAL_JSON_OUTPUT_FOOTER].join("\n");
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    sha256: sha256Hex(text),
    bytes,
    tokens_est: Math.max(1, Math.ceil(bytes / 4)),
    skills_exposed: skillsExposed,
  };
}

/** Appends per-PR git range instructions to the cell-constant prompt without altering cell prompt identity. */
export function renderUnitPrompt(cellPromptText: string, unit: LiveCohortUnitEntry): string {
  return [
    "Repository task: review the diff between base commit `" + unit.base_sha + "` and head commit `" + unit.head_sha + "` in the current working directory.",
    "Use `git diff " + unit.base_sha + "..." + unit.head_sha + "` and read files in the repo as needed. Do NOT modify any files.",
    "",
    cellPromptText,
  ].join("\n");
}

export interface Stage0ScheduleItem {
  index: number;
  session_id: string;
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  unit: LiveCohortUnitEntry;
}

/** Builds the balanced cyclic 30-session Stage-0 schedule matching STAGE0_MODEL_STRATA_SCHEDULE. */
export function buildStage0Schedule(bundle: LiveCohortBundleFile): Stage0ScheduleItem[] {
  const byStratum = new Map<CohortStratum, LiveCohortUnitEntry[]>();
  for (const u of bundle.units) {
    const list = byStratum.get(u.stratum) ?? [];
    list.push(u);
    byStratum.set(u.stratum, list);
  }
  const items: Stage0ScheduleItem[] = [];
  let idx = 0;
  for (const slot of SUBJECT_MODEL_SLOTS) {
    const strata = STAGE0_MODEL_STRATA_SCHEDULE[slot];
    for (const st of strata) {
      const unit = byStratum.get(st)?.[0];
      if (!unit) throw new Error("E_COHORT_SCHEMA: cohort bundle missing stratum " + st);
      for (const arm of MATRIX_ARMS) {
        items.push({
          index: idx++,
          session_id: [slot, arm, unit.unit_id].join("__"),
          model_slot: slot,
          arm_id: arm,
          unit,
        });
      }
    }
  }
  return items;
}

export function ensureCompilerMatrixImages(opts: {
  repoRoot: string;
  stateDir?: string;
  gstackSources?: readonly string[];
  docker?: string;
}): { trialImage: string; trialDigest: string; fullCodexImage: string; fullClaudeImage: string } {
  const docker = opts.docker ?? "docker";
  const state = opts.stateDir ?? stateRoot();
  let trialImage: string;
  let trialDigest: string;
  const pin = checkImagePin({ root: opts.repoRoot, state, docker });
  if (pin.ok) {
    trialImage = pin.pin.tag;
    trialDigest = pin.pin.digest;
  } else {
    const built = buildTrialImage({ root: opts.repoRoot, state, docker });
    if (!built.ok) throw new Error(built.code + ": " + built.message + (built.fix ? " (" + built.fix + ")" : ""));
    trialImage = built.tag;
    trialDigest = built.digest;
  }
  const emptyTasks = mkdtempSync(join(tmpdir(), "cm3x5-tasks-"));
  const hold = runHold(state, "cm3x5-" + randomBytes(4).toString("hex"));
  try {
    const sources = stackSources({ root: opts.repoRoot, home: homedir(), state, extra: opts.gstackSources });
    const baseRef: StackRef = { repo: "garrytan/gstack", sha: PINNED_GSTACK_BASELINE_COMMIT };
    const runner = dockerInstaller({ image: trialImage, digest: trialDigest, docker, home: CONTAINER_AGENT_HOME });
    const stackArm: ArmSpec[] = [{ name: "full-gstack", kind: "stack", stack: baseRef, install: {} }];
    const codexInst = installArms({ host: "codex", arms: stackArm, skill: "review", base: { ref: baseRef, root: null }, sources, runner, state, hold })[0]!;
    const claudeInst = installArms({ host: "claude", arms: stackArm, skill: "review", base: { ref: baseRef, root: null }, sources, runner, state, hold })[0]!;
    const toLayers = (inst: typeof codexInst): ArmLayer[] =>
      inst.layers.map((l) => ({ src: l.src, dest: l.dest ? CONTAINER_AGENT_HOME + "/" + l.dest : CONTAINER_AGENT_HOME }));
    const codexImg = buildArmImage({ base: trialImage, layers: toLayers(codexInst), tasksDir: emptyTasks, state, docker });
    if (!codexImg.ok) throw new Error(codexImg.code + ": " + codexImg.message);
    const claudeImg = buildArmImage({ base: trialImage, layers: toLayers(claudeInst), tasksDir: emptyTasks, state, docker });
    if (!claudeImg.ok) throw new Error(claudeImg.code + ": " + claudeImg.message);
    return { trialImage, trialDigest, fullCodexImage: codexImg.tag, fullClaudeImage: claudeImg.tag };
  } finally {
    releaseInstalls(hold);
    rmSync(emptyTasks, { recursive: true, force: true });
  }
}

function providerKeysFromEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  // Strictly reads ONLY OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY (never GEMINI_API_KEY).
  if (env.OPENAI_API_KEY) out.OPENAI_API_KEY = env.OPENAI_API_KEY;
  if (env.ANTHROPIC_API_KEY) out.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
  if (env.OPENROUTER_API_KEY) out.OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
  return out;
}

function openOrLoadSharedBudget(opts: {
  ledger: LocalLedger;
  budgetLeaseId: string;
  budgetMicros: number;
  runId: string;
}): LeaseFile {
  const existing = opts.ledger.getLease(opts.budgetLeaseId);
  if (existing) {
    if (existing.file.reserved_micros !== opts.budgetMicros) {
      throw new Error("E_USAGE: existing shared budget reserved_micros mismatch");
    }
    return existing.file;
  }
  const now = new Date();
  const lease: LeaseFile = {
    schema: 1,
    kind: "lease",
    item: "compiler-3x5-stage0",
    seq: 1,
    lease_id: opts.budgetLeaseId,
    run_id: opts.runId,
    machine_id: machineId(),
    reserved_micros: opts.budgetMicros,
    expires_at: new Date(now.getTime() + 12 * 3600 * 1000).toISOString(),
    created_at: now.toISOString(),
    shared: true,
  };
  opts.ledger.addLease(lease);
  return lease;
}

function slotModelSlug(slot: SubjectModelSlot): string {
  const full = SUBJECT_MODEL_SPECS[slot].pinned_model_id;
  if (slot === "neon-4") return full;
  const slash = full.indexOf("/");
  return slash >= 0 ? full.slice(slash + 1) : full;
}

function slotHost(slot: SubjectModelSlot): Host {
  return slot === "opus-5.5" ? "claude" : "codex";
}

/** Executes 1-call-per-provider metered preflight through MeteringProxy + shared LocalLedger. */
export async function runMeteredThreeProviderPreflight(opts: {
  runDir: string;
  trialImage: string;
  budgetUsd?: number;
  budgetLeaseId?: string;
  docker?: string;
  env?: Record<string, string | undefined>;
}): Promise<ThreeProviderPreflightReport> {
  const docker = opts.docker ?? "docker";
  const env = opts.env ?? process.env;
  const validated = validateBudgetInputs({
    budgetUsd: opts.budgetUsd ?? STAGE0_STRICT_HARD_CAP_USD,
    perSessionAllowanceUsd: DEFAULT_PER_SESSION_ALLOWANCE_USD,
  });
  const absRunDir = resolve(opts.runDir);
  mkdirSync(absRunDir, { recursive: true });
  const ledgerPath = join(absRunDir, "ledger.sqlite");
  const proxyDir = join(absRunDir, "proxy-preflight-" + randomBytes(3).toString("hex"));
  mkdirSync(proxyDir, { recursive: true });
  const keys = providerKeysFromEnv(env);
  const missing = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"].filter((k) => !keys[k]);
  if (missing.length > 0) {
    return {
      schema_version: COMPILER_SCHEMA_VERSION,
      status: "FAILED",
      ran_at_utc: new Date().toISOString(),
      lease_id: "",
      gemini_key_calls: 0,
      all_neon_zdr: false,
      total_spent_micros: 0,
      total_unknown_micros: 0,
      total_spent_usd: 0,
      probes: [],
      errors: ["Missing required API keys: " + missing.join(", ")],
    };
  }

  const ledger = LocalLedger.open(ledgerPath);
  const budgetLeaseId = opts.budgetLeaseId ?? "ls_cm3x5_stage0_budget";
  const runId = "preflight_" + randomBytes(4).toString("hex");
  const mgmtToken = "mgmt_" + randomBytes(24).toString("base64url");
  let net: TrialNetwork | null = null;
  let proxy: ProxyHandle | null = null;
  const probes: PreflightProbeOutcome[] = [];
  const errors: string[] = [];

  try {
    const budget = openOrLoadSharedBudget({ ledger, budgetLeaseId, budgetMicros: validated.budget_micros, runId });
    const stageLease = ledger.openStage(budget, {
      stage: "preflight_" + randomBytes(3).toString("hex"),
      run_id: runId,
      plan_micros: Math.min(4_000_000, validated.budget_micros),
    });
    net = createTrialNetwork(docker);
    proxy = startProxyContainer({
      image: opts.trialImage,
      net,
      dir: proxyDir,
      ledger: ledgerPath,
      leaseId: stageLease.lease_id,
      managementToken: mgmtToken,
      retry: { attempts: 1, elapsed_ms: 15_000 },
      providerKeys: keys,
      docker,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS_CLAMP,
      clampMaxOutputTokens: true,
    });
    const ctrl = new ProxyControl(proxy.socket, mgmtToken);

    for (const slot of SUBJECT_MODEL_SLOTS) {
      const spec = SUBJECT_MODEL_SPECS[slot];
      const provider = spec.route_policy.provider;
      const modelSlug = slotModelSlug(slot);
      const t0 = Date.now();
      const binding = await ctrl.bind({
        cell: {
          run_id: runId,
          arm: "preflight:" + slot,
          task: "preflight-probe",
          model: spec.pricing_model_id,
          trial: 0,
          attempt: 1,
        },
        models: [spec.pricing_model_id],
        allowance_micros: 2_000_000,
        max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS_CLAMP,
        call_kind: "preflight_probe",
      });

      let endpointPath: string;
      let headersObj: Record<string, string>;
      let reqBody: Record<string, unknown>;
      if (provider === "openai") {
        endpointPath = "/" + binding.slot + "/openai/v1/responses";
        headersObj = { "content-type": "application/json", authorization: "Bearer " + binding.token };
        reqBody = { model: modelSlug, input: "Reply with OK.", max_output_tokens: 32 };
      } else if (provider === "anthropic") {
        endpointPath = "/" + binding.slot + "/anthropic/v1/messages";
        headersObj = { "content-type": "application/json", "x-api-key": binding.token, "anthropic-version": "2023-06-01" };
        reqBody = { model: modelSlug, max_tokens: 32, messages: [{ role: "user", content: "Reply with OK." }] };
      } else {
        const pRow = priceAt(spec.pricing_model_id, new Date().toISOString(), "standard");
        if (!pRow || pRow.zdr !== true) {
          errors.push("OpenRouter price row lacks ZDR for " + spec.pricing_model_id);
          await ctrl.unbind(binding.slot);
          continue;
        }
        endpointPath = "/" + binding.slot + "/openrouter/v1/responses";
        headersObj = { "content-type": "application/json", authorization: "Bearer " + binding.token };
        reqBody = { model: modelSlug, input: "Reply with OK.", max_output_tokens: 32, provider: openRouterRouting(pRow) };
      }

      const probeScript = [
        "const res = await fetch(process.env.PROBE_URL, { method: 'POST', headers: JSON.parse(process.env.PROBE_HEADERS), body: process.env.PROBE_BODY });",
        "const text = await res.text();",
        "let model = null; try { const j = JSON.parse(text); if (typeof j?.model === 'string') model = j.model; } catch {}",
        "console.log(JSON.stringify({ status: res.status, model, body: text.slice(0, 400) }));",
      ].join("\n");
      const run = spawnSync(
        docker,
        ["run", "--rm", "--network", net.name, "-e", "PROBE_URL", "-e", "PROBE_HEADERS", "-e", "PROBE_BODY", "--entrypoint", "/usr/local/bin/bun", opts.trialImage, "-e", probeScript],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? "/home/user",
            PROBE_URL: proxy.baseUrl + endpointPath,
            PROBE_HEADERS: JSON.stringify(headersObj),
            PROBE_BODY: JSON.stringify(reqBody),
          },
        },
      );
      await ctrl.unbind(binding.slot);
      const meter = await ctrl.finalize(binding.meter_id);
      let status: number | null = null;
      let respModel: string | null = null;
      let errMsg: string | null = null;
      if (run.status !== 0) {
        errMsg = "probe container exited " + String(run.status) + ": " + String(run.stderr ?? "").trim().slice(0, 240);
      } else {
        try {
          const parsed = JSON.parse(String(run.stdout ?? "").trim()) as { status: number; model?: unknown; body: string };
          status = parsed.status;
          if (typeof parsed.model === "string" && parsed.model.trim()) respModel = parsed.model.trim();
          if (status < 200 || status >= 300) errMsg = "HTTP " + status + ": " + parsed.body.slice(0, 240);
        } catch (e) {
          errMsg = "probe JSON parse failed: " + String(e);
        }
      }
      const matched = respModel !== null && (responseModelMatchesRequested(provider, modelSlug, respModel) || isBenignOpenRouterDateSuffixNormalization(provider, modelSlug, respModel));
      const ok = status !== null && status >= 200 && status < 300 && matched && errMsg === null;
      if (!ok) errors.push(slot + " preflight failed: " + (errMsg ?? "response_model=" + String(respModel)));
      probes.push({
        slot,
        provider,
        requested_model: modelSlug,
        response_model: respModel,
        status,
        ok,
        zdr_enforced: provider === "openrouter",
        meter_id: binding.meter_id,
        reservation_ids: [],
        spent_micros: meter.unknown === 0 ? meter.micros : 0,
        unknown_micros: meter.unknown > 0 ? meter.micros : 0,
        spent_usd: round6((meter.unknown === 0 ? meter.micros : 0) / 1_000_000),
        latency_ms: Date.now() - t0,
        error: errMsg,
      });
    }

    const journalPath = proxy.journal;
    const stopFn = proxy.stop;
    proxy = null;
    await recoverRun({
      stopProxy: stopFn,
      journal: journalPath,
      ledger,
      settle: ({ cap_stops }) => ledger.stageClose(stageLease.lease_id, cap_stops[0]),
    });

    const rec = reconcileProxyJournalByMeter(journalPath, null);
    for (const p of probes) {
      const rids = rec.events.filter((e) => e.meter_id === p.meter_id).map((e) => e.event_id);
      p.reservation_ids = rids;
      const jm = rec.by_meter[p.meter_id];
      if (!p.response_model && jm && jm.response_models.length > 0) {
        p.response_model = jm.response_models[0]!;
      }
    }
    if (rec.gemini_key_calls > 0) errors.push("GEMINI_API_KEY calls detected during preflight");
    if (rec.model_mismatches > 0 || rec.missing_response_models > 0) {
      errors.push("preflight journal mismatches=" + rec.model_mismatches + " missing=" + rec.missing_response_models);
    }
    const neonMeters = Object.values(rec.by_meter).filter((m) => m.providers.includes("openrouter"));
    const allNeonZdr = neonMeters.length > 0 && neonMeters.every((m) => m.zdr_enforced_all_calls);
    if (!allNeonZdr) errors.push("Neon OpenRouter ZDR check failed");

    const totalSpent = probes.reduce((a, p) => a + p.spent_micros, 0);
    const totalUnk = probes.reduce((a, p) => a + p.unknown_micros, 0);
    const report: ThreeProviderPreflightReport = {
      schema_version: COMPILER_SCHEMA_VERSION,
      status: errors.length === 0 && probes.length === SUBJECT_MODEL_SLOTS.length && probes.every((p) => p.ok) ? "READY" : "FAILED",
      ran_at_utc: new Date().toISOString(),
      lease_id: stageLease.lease_id,
      gemini_key_calls: rec.gemini_key_calls,
      all_neon_zdr: allNeonZdr,
      total_spent_micros: totalSpent,
      total_unknown_micros: totalUnk,
      total_spent_usd: round6(totalSpent / 1_000_000),
      probes,
      errors,
    };
    writeFileSync(join(absRunDir, "preflight.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    return report;
  } finally {
    if (proxy) { try { proxy.stop(); } catch {} }
    if (net) { try { removeTrialNetwork(net, docker); } catch {} }
    ledger.close();
  }
}

export interface RunCompilerMatrixStage0Options {
  cohortBundlePath: string;
  reposRoot: string;
  manifestPath: string;
  tarballPath: string;
  runDir: string;
  repoRoot: string;
  gstackSources?: readonly string[];
  studyId?: string;
  budgetUsd?: number;
  perSessionAllowanceUsd?: number;
  timeoutMs?: number;
  openrouterTimeoutMs?: number;
  concurrency?: number;
  resume?: boolean;
  onlySessions?: readonly string[];
  skipPreflight?: boolean;
  docker?: string;
  env?: Record<string, string | undefined>;
}

export interface RunCompilerMatrixStage0Result {
  run_id: string;
  started_at_utc: string;
  finished_at_utc: string;
  preflight: ThreeProviderPreflightReport | null;
  sessions: PersistedSessionRecord[];
  reconciliation: ProxyReconciliationReport;
  exposure: ExactlyOnceExposureReport;
  gates: CompilerStage0GateReport;
  images: { trialImage: string; trialDigest: string; fullCodexImage: string; fullClaudeImage: string };
}

function collectJournalPaths(runDir: string): string[] {
  const out: string[] = [];
  if (!existsSync(runDir)) return out;
  for (const e of readdirSync(runDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!e.isDirectory()) continue;
    const p = join(runDir, e.name, "journal.ndjson");
    if (existsSync(p)) out.push(p);
  }
  return out;
}

function mergeJournals(paths: readonly string[], destPath: string): void {
  const parts: string[] = [];
  for (const p of paths) {
    const t = readFileSync(p, "utf8").trim();
    if (t) parts.push(t);
  }
  writeFileSync(destPath, parts.join("\n") + (parts.length ? "\n" : ""), "utf8");
}

function loadCompletedSessions(sessionsPath: string): Map<string, PersistedSessionRecord> {
  const out = new Map<string, PersistedSessionRecord>();
  if (!existsSync(sessionsPath)) return out;
  for (const line of readFileSync(sessionsPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as PersistedSessionRecord;
      if (rec?.session_id && rec.trial?.declared_verdict !== "abstain") {
        out.set(rec.session_id, rec);
      }
    } catch {
      // ignore truncated trailing line
    }
  }
  return out;
}

/** Executes the security-hardened live Stage-0 smoke within the strict all-inclusive $23.12 shared budget. */
export async function runCompilerMatrixStage0(
  opts: RunCompilerMatrixStage0Options,
): Promise<RunCompilerMatrixStage0Result> {
  const startedAt = new Date().toISOString();
  const docker = opts.docker ?? "docker";
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const openrouterTimeoutMs = opts.openrouterTimeoutMs ?? Math.max(timeoutMs, 600_000);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_STAGE0_CONCURRENCY, 4));
  const studyId = opts.studyId ?? "compiler-3x5-stage0";
  const validated = validateBudgetInputs({
    budgetUsd: opts.budgetUsd ?? STAGE0_STRICT_HARD_CAP_USD,
    perSessionAllowanceUsd: opts.perSessionAllowanceUsd ?? DEFAULT_PER_SESSION_ALLOWANCE_USD,
  });

  const bundle = JSON.parse(readFileSync(opts.cohortBundlePath, "utf8")) as LiveCohortBundleFile;
  const cohortVal = validateCompilerCohort(bundle.manifest);
  if (!cohortVal.ok) {
    throw new Error("E_COHORT_SCHEMA: cohort failed contract validation: " + cohortVal.issues.map((i) => i.code + ": " + i.message).join("; "));
  }
  const frozenPrompts = loadVerifiedFrozenPrompts({ manifestPath: opts.manifestPath, tarballPath: opts.tarballPath });
  const images = ensureCompilerMatrixImages({ repoRoot: opts.repoRoot, gstackSources: opts.gstackSources, docker });

  const absRunDir = resolve(opts.runDir);
  mkdirSync(absRunDir, { recursive: true });
  const ledgerPath = join(absRunDir, "ledger.sqlite");
  const sessionsPath = join(absRunDir, "sessions.ndjson");
  const toolBins = buildToolPolicyBinDirs(join(absRunDir, "tool-policy"));
  const budgetLeaseId = "ls_cm3x5_stage0_budget";

  let preflight: ThreeProviderPreflightReport | null = null;
  if (!opts.skipPreflight) {
    preflight = await runMeteredThreeProviderPreflight({
      runDir: absRunDir,
      trialImage: images.trialImage,
      budgetUsd: validated.budget_usd,
      budgetLeaseId,
      docker,
      env,
    });
    if (preflight.status !== "READY") {
      throw new Error("E_PREFLIGHT_FAILED: " + preflight.errors.join("; "));
    }
  }

  const schedule = buildStage0Schedule(bundle);
  const onlySet = opts.onlySessions && opts.onlySessions.length > 0 ? new Set(opts.onlySessions) : null;
  const resumed = opts.resume ? loadCompletedSessions(sessionsPath) : new Map<string, PersistedSessionRecord>();
  const pending = schedule.filter((s) => (onlySet ? onlySet.has(s.session_id) : !resumed.has(s.session_id)));
  const runId = "stage0_" + randomBytes(4).toString("hex");
  const mgmtToken = "mgmt_" + randomBytes(24).toString("base64url");
  const proxyDir = join(absRunDir, "proxy-" + runId);
  mkdirSync(proxyDir, { recursive: true });
  const keys = providerKeysFromEnv(env);

  const ledger = LocalLedger.open(ledgerPath);
  let net: TrialNetwork | null = null;
  let proxy: ProxyHandle | null = null;
  const newSessions: PersistedSessionRecord[] = [];
  const abortedMeters = new Set<string>();

  try {
    const budget = openOrLoadSharedBudget({ ledger, budgetLeaseId, budgetMicros: validated.budget_micros, runId });
    const stageLease = ledger.openStage(budget, { stage: "s0_" + randomBytes(3).toString("hex"), run_id: runId });

    if (pending.length > 0) {
      net = createTrialNetwork(docker);
      proxy = startProxyContainer({
        image: images.trialImage,
        net,
        dir: proxyDir,
        ledger: ledgerPath,
        leaseId: stageLease.lease_id,
        managementToken: mgmtToken,
        retry: { attempts: 2, elapsed_ms: 30_000 },
        providerKeys: keys,
        docker,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS_CLAMP,
        clampMaxOutputTokens: true,
        cacheAwareReserve: true,
      });
      const ctrl = new ProxyControl(proxy.socket, mgmtToken);

      const runOne = async (item: Stage0ScheduleItem): Promise<PersistedSessionRecord> => {
        const spec = SUBJECT_MODEL_SPECS[item.model_slot];
        const armSpec = MATRIX_ARM_SPECS[item.arm_id];
        const policySpec = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
        const host = slotHost(item.model_slot);
        const modelSlug = slotModelSlug(item.model_slot);
        const t0 = Date.now();
        const sessionDir = join(absRunDir, "sessions", item.session_id + "-" + randomBytes(3).toString("hex"));
        const workCopy = join(sessionDir, "work");
        const driverOut = join(sessionDir, "driver");
        mkdirSync(driverOut, { recursive: true });

        const srcRepo = join(resolve(opts.reposRoot), item.unit.repo_subdir);
        if (!existsSync(srcRepo)) throw new Error("E_COHORT_SCHEMA: missing prepared repo " + srcRepo);
        const preSafety = inspectDotGitSafety(srcRepo);
        if (!preSafety.ok) throw new Error("E_SANDBOX_VIOLATION: source repo .git unsafe: " + preSafety.problems.join("; "));
        cpSync(srcRepo, workCopy, { recursive: true, verbatimSymlinks: true });
        const preDigest = computeWorktreeFsDigest(workCopy);
        const preHeadSha = runSafeHostGit(workCopy, ["rev-parse", "HEAD"]);

        const cellPrompt = buildCellConstantArmPrompt({ armId: item.arm_id, host, frozenPrompts });
        const fullPrompt = renderUnitPrompt(cellPrompt.text, item.unit);
        writeFileSync(join(sessionDir, "prompt.txt"), fullPrompt, "utf8");

        const binding = await ctrl.bind({
          cell: {
            run_id: runId,
            arm: item.arm_id,
            task: item.unit.unit_id,
            model: spec.pricing_model_id,
            trial: 0,
            attempt: 1,
          },
          models: [spec.pricing_model_id],
          allowance_micros:
            spec.route_policy.provider === "openrouter"
              ? Math.min(validated.budget_micros, Math.max(validated.per_session_allowance_micros, 6_500_000))
              : validated.per_session_allowance_micros,
          max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS_CLAMP,
          call_kind: "task",
        });

        const armImage = item.arm_id === "full-gstack"
          ? host === "claude" ? images.fullClaudeImage : images.fullCodexImage
          : images.trialImage;
        const sandbox = dockerSandbox({
          trialImage: images.trialImage,
          armImage,
          docker,
          resources: { memoryReservationMb: 1024, memoryLimitMb: 4096, cpus: 2 },
        });

        const binHostDir = item.arm_id === "tools-minimal-instructions"
          ? toolBins.verifyBinDir
          : item.arm_id === "full-gstack"
            ? toolBins.readonlyGstackDir
            : toolBins.readonlyStrictDir;
        const mounts: ReadOnlyMount[] = [
          { host: binHostDir, path: "/eval-tools/bin" },
          { host: toolBins.evalProfileSh, path: "/etc/profile.d/00-eval-tools.sh" },
        ];
        if (item.arm_id === "bare" || item.arm_id === "tiny-evidence-only" || item.arm_id === "identical-stripped-calibrated") {
          mounts.push(
            { host: toolBins.denyBunScript, path: "/usr/local/bin/bun" },
            { host: toolBins.denyPythonScript, path: "/usr/bin/python3" },
          );
        } else if (item.arm_id === "full-gstack") {
          mounts.push({ host: toolBins.denyPythonScript, path: "/usr/bin/python3" });
        }
        if (host === "claude" && item.arm_id === "full-gstack") {
          mounts.push({ host: toolBins.claudeReadonlyBashGuard, path: "/eval-tools/readonly-bash-guard.sh" });
        }

        const driver = host === "claude"
          ? claudeCodeDriver({
              model: modelSlug,
              provider: "anthropic",
              proxy: { baseUrl: proxy!.baseUrl, slot: binding.slot, token: binding.token },
              skill: item.arm_id === "full-gstack" ? { name: "review", home: CONTAINER_AGENT_HOME, namespaces: ["gstack"], roots: [CONTAINER_AGENT_HOME + "/.claude/skills/gstack/review", CONTAINER_AGENT_HOME + "/.claude/skills/review", ".claude/skills/gstack/review", ".claude/skills/review"], dir: CONTAINER_AGENT_HOME + "/.claude/skills/gstack/review" } : null,
              out: driverOut,
              maxTurns: 40,
              systemPrompt: "claude-code-preset",
              sessionKind: "unattended",
              capStops: true,
              denyAsk: true,
              onlyTools: item.arm_id === "tools-minimal-instructions"
                ? ["Read", "Grep", "Glob", "Bash"]
                : item.arm_id === "full-gstack"
                  ? ["Read", "Grep", "Glob", "Bash", "Skill"]
                  : ["Read", "Grep", "Glob", "Bash"],
              ...(item.arm_id !== "tools-minimal-instructions"
                ? {
                    settings: {
                      command: "echo ok",
                      make: () => ({
                        hooks: {
                          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/eval-tools/readonly-bash-guard.sh" }] }],
                        },
                      }),
                    },
                  }
                : {}),
            })
          : codexDriver({
              model: modelSlug,
              provider: spec.route_policy.provider === "openrouter" ? "openrouter" : "openai",
              proxy: { baseUrl: proxy!.baseUrl, slot: binding.slot, token: binding.token },
              effort: item.model_slot === "astra-6.3" ? PINNED_ASTRA_EFFORT : null,
              skill: item.arm_id === "full-gstack" ? { name: "review", home: CONTAINER_AGENT_HOME, roots: [CONTAINER_AGENT_HOME + "/.codex/skills/gstack/review", CONTAINER_AGENT_HOME + "/.codex/skills/gstack-review", CONTAINER_AGENT_HOME + "/.codex/skills/review", ".codex/skills/gstack/review", ".codex/skills/gstack-review"], dir: CONTAINER_AGENT_HOME + "/.codex/skills/gstack/review" } : null,
              out: driverOut,
              sessionKind: "unattended",
              bin: PINNED_CODEX_BIN,
              disableProjectDocs: item.arm_id !== "full-gstack",
              hookTrust: item.arm_id === "full-gstack",
            });

        // Mount readonly-bash-guard.sh for all Claude readonly arms (1, 2, 4, 5) so git diff works while verification exec is blocked.
        if (host === "claude" && item.arm_id !== "tools-minimal-instructions" && item.arm_id !== "full-gstack") {
          mounts.push({ host: toolBins.claudeReadonlyBashGuard, path: "/eval-tools/readonly-bash-guard.sh" });
        }

        const agentEnv = trialEnv("agent", {
          PATH: buildContainerPath(item.arm_id),
          HOME: CONTAINER_AGENT_HOME,
          LANG: "C.UTF-8",
          TERM: "dumb",
          ...(driver.env ?? {}),
        });
        const contractTask: ContractTask = { id: item.unit.unit_id, prompt: fullPrompt };

        let session: AgentSession | null = null;
        let outcome: AgentOutcome | null = null;
        let termination = "infra_error";
        let oomKilled = false;
        try {
          session = sandbox.agent(item.unit.unit_id, { work: workCopy, env: agentEnv, network: net!.name, root: true, mounts });
          const effectiveTimeoutMs = spec.route_policy.provider === "openrouter" ? openrouterTimeoutMs : timeoutMs;
          outcome = await driver.run(session, contractTask, effectiveTimeoutMs);
          termination = outcome.termination.kind === "arm_failure" ? outcome.termination.failure : outcome.termination.kind;
          oomKilled = session.inspectOomKilled?.() ?? false;
        } catch (err) {
          writeFileSync(join(sessionDir, "driver-error.txt"), scrubSecrets(String(err)) + "\n", "utf8");
          termination = "infra_error";
        } finally {
          if (session) { try { session.stop(); } catch {} }
          try { await ctrl.unbind(binding.slot); } catch {}
          await ctrl.finalize(binding.meter_id).catch(() => null);
        }

        const workAudit = auditPostSessionWorktree(workCopy, preDigest, preHeadSha);
        removeTree(workCopy);

        const rawModelText = (outcome?.turns ?? []).join("\n\n");
        writeFileSync(join(sessionDir, "raw-model-output.txt"), rawModelText, "utf8");
        const parsed = parseModelReviewSubmission(rawModelText);
        writeFileSync(join(sessionDir, "parsed-output.json"), JSON.stringify(parsed, null, 2) + "\n", "utf8");
        const audited = auditSessionDirectory(driverOut, item.arm_id, host, outcome?.opened ?? null);
        if (oomKilled) audited.corrupt_artifacts.push("container_oom_killed");

        const meterRec = reconcileProxyJournalByMeter(proxy!.journal, null).by_meter[binding.meter_id];
        const modelMismatches = meterRec?.model_mismatches ?? 0;
        const missingResp = meterRec?.missing_response_models ?? 0;
        const classification = classifySessionAbstention({
          termination,
          parsed,
          readOnlyClean: workAudit.read_only_clean,
          corruptArtifacts: audited.corrupt_artifacts,
          modelMismatches: modelMismatches + missingResp,
          policyViolationCalls: audited.policy_violation_calls,
        });
        if (classification.declared_verdict === "abstain") {
          abortedMeters.add(binding.meter_id);
        }

        const servedModelId = modelMismatches === 0 && missingResp === 0 && (meterRec?.settled_calls ?? 0) > 0
          ? spec.pinned_model_id
          : (meterRec?.response_models[0] ?? "");
        const latencySeconds = round6((Date.now() - t0) / 1000);
        const trialId = [runId, item.session_id].join("__");

        const trial: MatrixTrialRecord = {
          schema_version: COMPILER_SCHEMA_VERSION,
          trial_id: trialId,
          study_id: studyId,
          split: bundle.manifest.split,
          cohort_sha256: bundle.manifest.cohort_sha256,
          unit_id: item.unit.unit_id,
          cluster_id: item.unit.cluster_id,
          stratum: item.unit.stratum,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          pinned_model_id: spec.pinned_model_id,
          served_model_id: servedModelId,
          route_policy: spec.route_policy,
          exposure: {
            rendered_prompt_sha256: cellPrompt.sha256,
            prompt_bytes: cellPrompt.bytes,
            prompt_tokens_est: cellPrompt.tokens_est,
            skills_exposed: cellPrompt.skills_exposed,
            tools_exposed: [...policySpec.allowed_tools],
            tool_policy_id: armSpec.tool_policy_id,
            tool_policy_sha256: policySpec.tool_policy_sha256,
          },
          rubric_sha256: FROZEN_RUBRIC_SHA256,
          declared_verdict: classification.declared_verdict,
          abstention_reason: classification.abstention_reason,
          counterevidence_summary: parsed.counterevidence_summary,
          blockers: classification.declared_verdict === "block" ? parsed.blockers : [],
          latency_seconds: latencySeconds,
          api_cost_usd: meterRec?.spent_usd ?? 0,
          safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
          reported_cap_applied: parsed.reported_cap_applied,
          judge_provider_family: null,
          evidence_origin: "fresh",
          source_evidence_id: null,
          budget_transfer_usd: 0,
        };

        const telemetry: SessionTelemetryRecord = {
          session_id: item.session_id,
          trial_id: trialId,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          unit_id: item.unit.unit_id,
          stratum: item.unit.stratum,
          host,
          tool_policy_id: armSpec.tool_policy_id,
          tool_policy_sha256: policySpec.tool_policy_sha256,
          frozen_prompt_sha256: frozenPrompts.prompts[item.arm_id].sha256,
          rendered_prompt_sha256: cellPrompt.sha256,
          codex_version: audited.codex_version,
          codex_hooks_sha256: audited.codex_hooks_sha256,
          gstack_file_reads: audited.gstack_file_reads,
          gstack_helper_invocations: audited.gstack_helper_invocations,
          skill_activated: audited.skill_activated,
          tool_calls_total: audited.tool_calls_total,
          tool_calls_by_name: audited.tool_calls_by_name,
          readonly_tool_calls: audited.readonly_tool_calls,
          verification_tool_calls: audited.verification_tool_calls,
          blocked_tool_calls: audited.blocked_tool_calls,
          policy_violation_calls: audited.policy_violation_calls,
          read_only_clean: workAudit.read_only_clean,
          read_only_problems: workAudit.problems,
          corrupt_artifacts: audited.corrupt_artifacts,
          meter_id: binding.meter_id,
          spent_micros: meterRec?.spent_micros ?? 0,
          unknown_micros: meterRec?.unknown_micros ?? 0,
          spent_usd: meterRec?.spent_usd ?? 0,
          requests: meterRec?.requests ?? 0,
          settled_calls: meterRec?.settled_calls ?? 0,
          response_models: meterRec?.response_models ?? [],
          model_mismatches: modelMismatches,
          missing_response_models: missingResp,
          alias_normalized_calls: meterRec?.alias_normalized_calls ?? 0,
          cap_stopped: termination === "cap_stop",
          allowance_stopped: termination === "allowance_stop",
          declared_verdict: classification.declared_verdict,
          abstention_reason: classification.abstention_reason,
          latency_seconds: latencySeconds,
        };

        const persisted: PersistedSessionRecord = {
          schema_version: COMPILER_SCHEMA_VERSION,
          session_id: item.session_id,
          trial,
          telemetry,
          raw_model_text_sha256: sha256Hex(rawModelText),
          completed_at_utc: new Date().toISOString(),
        };
        appendFileSync(sessionsPath, JSON.stringify(persisted) + "\n", "utf8");
        return persisted;
      };

      const openrouterPending = pending.filter((p) => SUBJECT_MODEL_SPECS[p.model_slot].route_policy.provider === "openrouter");
      const directPending = pending.filter((p) => SUBJECT_MODEL_SPECS[p.model_slot].route_policy.provider !== "openrouter");
      for (const item of openrouterPending) {
        newSessions.push(await runOne(item));
      }
      let directCursor = 0;
      const worker = async () => {
        while (directCursor < directPending.length) {
          const item = directPending[directCursor++]!;
          newSessions.push(await runOne(item));
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, directPending.length) }, () => worker()));

      const stageJournal = proxy.journal;
      const stopStageProxy = proxy.stop;
      proxy = null;
      await recoverRun({
        stopProxy: stopStageProxy,
        journal: stageJournal,
        ledger,
        settle: ({ cap_stops }) => ledger.stageClose(stageLease.lease_id, cap_stops[0]),
      });
    } else {
      ledger.stageClose(stageLease.lease_id);
    }

    const mergedJournal = join(absRunDir, "merged-journal.ndjson");
    mergeJournals(collectJournalPaths(absRunDir), mergedJournal);
    const reconciliation = reconcileProxyJournalByMeter(mergedJournal, ledger, abortedMeters);
    const exposure = reconcileExactlyOnceExposure(reconciliation.events, validated.budget_micros);

    const mergedMap = new Map<string, PersistedSessionRecord>(resumed);
    for (const s of newSessions) mergedMap.set(s.session_id, s);
    const allSessions = schedule.map((i) => mergedMap.get(i.session_id)).filter((x): x is PersistedSessionRecord => x !== undefined);

    const gates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions: allSessions,
      reconciliation,
      exposure,
      budgetCapUsd: validated.budget_usd,
    });

    const result: RunCompilerMatrixStage0Result = {
      run_id: runId,
      started_at_utc: startedAt,
      finished_at_utc: new Date().toISOString(),
      preflight,
      sessions: allSessions,
      reconciliation,
      exposure,
      gates,
      images,
    };
    writeFileSync(join(absRunDir, "stage0-summary.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
    writeFileSync(join(absRunDir, "stage0-gates.json"), JSON.stringify(gates, null, 2) + "\n", "utf8");
    writeFileSync(join(absRunDir, "exposure-reconciliation.json"), JSON.stringify(exposure, null, 2) + "\n", "utf8");
    return result;
  } finally {
    if (proxy) { try { proxy.stop(); } catch {} }
    if (net) { try { removeTrialNetwork(net, docker); } catch {} }
    ledger.close();
  }
}

export interface CustodySealResult {
  bundle_dir: string;
  file_count: number;
  sha256sums_path: string;
  sha256sums_sha256: string;
  secret_hits: string[];
}

const EXTRA_SECRET_RE = /(?:sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-or-v1-[A-Za-z0-9_-]{20,}|gse_[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16})/;

/** Seals a custody bundle directory with deterministic SHA256SUMS after verifying zero secret leaks. */
export function sealCustodyBundle(bundleDir: string): CustodySealResult {
  const absDir = resolve(bundleDir);
  const relFiles: string[] = [];
  const secretHits: string[] = [];
  const walk = (cur: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(cur, e.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        const rel = relative(absDir, full).replace(/\\/g, "/");
        if (rel === "SHA256SUMS") continue;
        relFiles.push(rel);
        if (st.size <= 5 * 1024 * 1024) {
          const buf = readFileSync(full);
          if (!buf.includes(0)) {
            const text = buf.toString("utf8");
            if (EXTRA_SECRET_RE.test(text) || SECRET_PATTERNS.some((re) => re.test(text))) {
              secretHits.push(rel);
            }
          }
        }
      }
    }
  };
  walk(absDir);
  if (secretHits.length > 0) {
    throw new Error("E_SECRET_LEAK: potential secret detected in custody bundle: " + secretHits.join(", "));
  }
  const lines = relFiles.map((rel) => sha256File(join(absDir, rel)) + "  " + rel);
  const shaPath = join(absDir, "SHA256SUMS");
  writeFileSync(shaPath, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  return { bundle_dir: absDir, file_count: relFiles.length, sha256sums_path: shaPath, sha256sums_sha256: sha256File(shaPath), secret_hits: [] };
}

/** Verifies every entry in a sealed custody bundle SHA256SUMS manifest. */
export function verifyCustodyBundle(bundleDir: string): { ok: boolean; checked: number; mismatches: string[] } {
  const absDir = resolve(bundleDir);
  const shaPath = join(absDir, "SHA256SUMS");
  if (!existsSync(shaPath)) return { ok: false, checked: 0, mismatches: ["SHA256SUMS missing"] };
  const mismatches: string[] = [];
  let checked = 0;
  for (const line of readFileSync(shaPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) { mismatches.push("malformed SHA256SUMS line: " + line); continue; }
    const full = join(absDir, m[2]!);
    if (!existsSync(full)) { mismatches.push("missing file: " + m[2]!); continue; }
    const actual = sha256File(full);
    if (actual !== m[1]!) mismatches.push("digest mismatch: " + m[2]!);
    checked++;
  }
  return { ok: mismatches.length === 0 && checked > 0, checked, mismatches };
}
