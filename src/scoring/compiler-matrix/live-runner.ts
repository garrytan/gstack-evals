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
  closeSync,
  cpSync,
  existsSync,
  openSync,
  readSync,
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
import { dirname, join, posix, relative, resolve } from "node:path";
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
  cap_stops?: number;
  allowance_stops?: number;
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
  ledger_verified: boolean;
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
  if (existsSync(join(dotGit, "modules"))) {
    problems.push(".git/modules is forbidden");
  }
  if (existsSync(join(dotGit, "objects", "info", "alternates"))) {
    problems.push(".git/objects/info/alternates is forbidden");
  }
  if (existsSync(join(dotGit, "objects", "info", "http-alternates"))) {
    problems.push(".git/objects/info/http-alternates is forbidden");
  }
  for (const forbiddenRel of ["commondir", "gitdir", "config.worktree", join("info", "grafts")]) {
    const fp = join(dotGit, forbiddenRel);
    if (lstatSync(fp, { throwIfNoEntry: false })) {
      problems.push(".git/" + forbiddenRel.replace(/\\/g, "/") + " is forbidden");
    }
  }
  const infoAttrs = join(dotGit, "info", "attributes");
  const iaStat = lstatSync(infoAttrs, { throwIfNoEntry: false });
  if (iaStat && iaStat.isFile()) {
    const attrText = readFileSync(infoAttrs, "utf8");
    if (/\b(?:filter|diff|merge)\s*=/i.test(attrText)) {
      problems.push("unsafe driver directive in .git/info/attributes");
    }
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
    const stripConfigComment = (s: string): string => {
      let inQuotes = false;
      let esc = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === '"') { inQuotes = !inQuotes; continue; }
        if (!inQuotes && (ch === "#" || ch === ";")) return s.slice(0, i);
      }
      return s;
    };
    const checkSectionAndKey = (sec: string, k: string) => {
      const fullKey = sec ? sec + "." + k : k;
      if (UNSAFE_GIT_CONFIG_KEY_RE.test(fullKey)) {
        problems.push("unsafe .git/config key: " + fullKey);
      }
    };
    const VALID_GIT_KEY_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
    let currentSection = "";
    for (const rawLine of rawCfg.split(/\r?\n/)) {
      if (/(?:^|[^\\])(?:\\\\)*\\$/.test(rawLine.trimEnd())) {
        problems.push("line continuation in .git/config is forbidden");
      }
      let remaining = stripConfigComment(rawLine).trim();
      if (!remaining) continue;
      while (remaining.startsWith("[")) {
        const headerMatch = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/.exec(remaining);
        if (!headerMatch) {
          problems.push("malformed .git/config section header: " + remaining.slice(0, 80));
          remaining = "";
          break;
        }
        const secName = headerMatch[1]!.toLowerCase();
        const subName = headerMatch[2] !== undefined ? headerMatch[2]!.toLowerCase() : "";
        currentSection = subName ? secName + "." + subName : secName;
        if (/^(?:include|includeif|filter|credential|alias|difftool|mergetool)(?:\.|$)/i.test(currentSection)) {
          problems.push("unsafe .git/config section: [" + currentSection + "]");
        }
        remaining = headerMatch[3]!.trim();
      }
      if (!remaining) continue;
      const eq = remaining.indexOf("=");
      const rawKey = eq >= 0 ? remaining.slice(0, eq).trim() : remaining;
      if (!VALID_GIT_KEY_RE.test(rawKey)) {
        problems.push("malformed .git/config key: " + remaining.slice(0, 80));
        continue;
      }
      checkSectionAndKey(currentSection, rawKey.toLowerCase());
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
      "-c", "core.attributesFile=/dev/null",
      "-c", "core.excludesFile=/dev/null",
      "-c", "diff.external=",
      "-c", "filter.lfs.clean=",
      "-c", "filter.lfs.smudge=",
      "-c", "filter.lfs.process=",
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

export const MAX_DIGEST_DEPTH = 40;
export const MAX_DIGEST_FILE_BYTES = 128 * 1024 * 1024;
export const MAX_DIGEST_TOTAL_BYTES = 1024 * 1024 * 1024;

export interface FsDigestLimits {
  maxDepth?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

function hashFileChunked(
  filePath: string,
  rel: string,
  statSize: number,
  state: { totalBytes: number; maxFileBytes: number; maxTotalBytes: number },
): string {
  if (statSize > state.maxFileBytes) {
    throw new Error("E_SANDBOX_VIOLATION: file exceeds digest size cap (" + statSize + " > " + state.maxFileBytes + "): " + rel);
  }
  if (state.totalBytes + statSize > state.maxTotalBytes) {
    throw new Error("E_SANDBOX_VIOLATION: worktree exceeds total digest byte cap (" + state.maxTotalBytes + "): " + rel);
  }
  const fh = createHash("sha256");
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(65_536);
  let fileBytes = 0;
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      fileBytes += n;
      state.totalBytes += n;
      if (fileBytes > state.maxFileBytes) {
        throw new Error("E_SANDBOX_VIOLATION: file exceeded digest size cap while reading: " + rel);
      }
      if (state.totalBytes > state.maxTotalBytes) {
        throw new Error("E_SANDBOX_VIOLATION: worktree exceeded total digest byte cap while reading: " + rel);
      }
      fh.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return fh.digest("hex");
}

/** Pure-FS deterministic SHA-256 over the entire worktree excluding .git (streamed in chunks with byte/depth caps). */
export function computeWorktreeFsDigest(repoDir: string, limits?: FsDigestLimits): string {
  const absRoot = resolve(repoDir);
  const hash = createHash("sha256");
  const maxDepth = limits?.maxDepth ?? MAX_DIGEST_DEPTH;
  const state = {
    totalBytes: 0,
    maxFileBytes: limits?.maxFileBytes ?? MAX_DIGEST_FILE_BYTES,
    maxTotalBytes: limits?.maxTotalBytes ?? MAX_DIGEST_TOTAL_BYTES,
  };
  const walk = (cur: string, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error("E_SANDBOX_VIOLATION: worktree directory depth exceeds cap (" + maxDepth + "): " + relative(absRoot, cur));
    }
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
        walk(full, depth + 1);
      } else if (st.isFile()) {
        const fh = hashFileChunked(full, rel, st.size, state);
        hash.update("F\0" + rel + "\0" + (st.mode & 0o777).toString(8) + "\0" + fh + "\n");
      } else {
        hash.update("O\0" + rel + "\0" + String(st.mode) + "\n");
      }
    }
  };
  walk(absRoot, 0);
  return hash.digest("hex");
}

/** Pure-FS deterministic SHA-256 over .git/ (excluding index stat cache, streamed in chunks with byte/depth caps). */
export function computeDotGitFsDigest(repoDir: string, limits?: FsDigestLimits): string {
  const dotGit = join(resolve(repoDir), ".git");
  const hash = createHash("sha256");
  const maxDepth = limits?.maxDepth ?? MAX_DIGEST_DEPTH;
  const state = {
    totalBytes: 0,
    maxFileBytes: limits?.maxFileBytes ?? MAX_DIGEST_FILE_BYTES,
    maxTotalBytes: limits?.maxTotalBytes ?? MAX_DIGEST_TOTAL_BYTES,
  };
  const walk = (cur: string, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error("E_SANDBOX_VIOLATION: .git directory depth exceeds cap (" + maxDepth + "): " + relative(dotGit, cur));
    }
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = join(cur, entry.name);
      const rel = relative(dotGit, full).replace(/\\/g, "/");
      if (rel === "index") continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update("L\0" + rel + "\0" + readlinkSync(full) + "\n");
      } else if (st.isDirectory()) {
        hash.update("D\0" + rel + "\n");
        walk(full, depth + 1);
      } else if (st.isFile()) {
        const fh = hashFileChunked(full, ".git/" + rel, st.size, state);
        hash.update("F\0" + rel + "\0" + (st.mode & 0o777).toString(8) + "\0" + fh + "\n");
      } else {
        hash.update("O\0" + rel + "\0" + String(st.mode) + "\n");
      }
    }
  };
  walk(dotGit, 0);
  return hash.digest("hex");
}

/** Pure-FS read of .git/HEAD resolved to a 40-hex commit SHA without running host git. */
function readHeadShaPureFs(repoDir: string): string | null {
  const dotGit = join(resolve(repoDir), ".git");
  const headPath = join(dotGit, "HEAD");
  const hst = lstatSync(headPath, { throwIfNoEntry: false });
  if (!hst || !hst.isFile() || hst.isSymbolicLink()) return null;
  const raw = readFileSync(headPath, "utf8").trim();
  if (/^[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
  if (raw.startsWith("ref:")) {
    const ref = raw.slice(4).trim();
    if (ref.includes("..") || ref.startsWith("/")) return null;
    const refFile = join(dotGit, ref);
    const rst = lstatSync(refFile, { throwIfNoEntry: false });
    if (rst && rst.isFile() && !rst.isSymbolicLink()) {
      const sha = readFileSync(refFile, "utf8").trim();
      return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
    }
    const packed = join(dotGit, "packed-refs");
    const pst = lstatSync(packed, { throwIfNoEntry: false });
    if (pst && pst.isFile() && !pst.isSymbolicLink()) {
      for (const l of readFileSync(packed, "utf8").split(/\r?\n/)) {
        if (!l || l.startsWith("#") || l.startsWith("^")) continue;
        const parts = l.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1] === ref && /^[0-9a-f]{40}$/i.test(parts[0]!)) {
          return parts[0]!.toLowerCase();
        }
      }
    }
  }
  return null;
}

/** Post-session worktree & .git immutability audit (strictly pure-FS, ZERO host git execution on untrusted container output). */
export function auditPostSessionWorktree(
  workCopy: string,
  preDigest: string,
  preHeadSha: string,
  preDotGitDigest?: string,
  limits?: FsDigestLimits,
): { read_only_clean: boolean; problems: string[] } {
  const problems: string[] = [];
  try {
    const safety = inspectDotGitSafety(workCopy);
    if (!safety.ok) {
      problems.push(...safety.problems.map((p) => "dot_git_unsafe: " + p));
      return { read_only_clean: false, problems };
    }
    const postDigest = computeWorktreeFsDigest(workCopy, limits);
    if (postDigest !== preDigest) {
      problems.push("worktree filesystem digest changed (" + preDigest.slice(0, 12) + " -> " + postDigest.slice(0, 12) + ")");
    }
    if (preDotGitDigest !== undefined) {
      const postDotGit = computeDotGitFsDigest(workCopy, limits);
      if (postDotGit !== preDotGitDigest) {
        problems.push(".git filesystem digest changed (" + preDotGitDigest.slice(0, 12) + " -> " + postDotGit.slice(0, 12) + ")");
      }
    }
    const postHead = readHeadShaPureFs(workCopy);
    if (!postHead || postHead !== preHeadSha.toLowerCase()) {
      problems.push("git HEAD mutated (" + preHeadSha + " -> " + String(postHead) + ")");
    }
  } catch (err) {
    problems.push("post-session pure-FS audit failed: " + String(err));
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

/** Validates standalone preflight budgetUsd fail-closed without requiring >= perSessionAllowanceUsd. */
export function validatePreflightBudgetUsd(budgetUsd: number): { budget_usd: number; budget_micros: number } {
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 10_000) {
    throw new Error("E_USAGE: budgetUsd must be a positive finite number <= 10000, got " + String(budgetUsd));
  }
  const budgetMicros = Math.round(budgetUsd * 1_000_000);
  if (budgetMicros <= 0) {
    throw new Error("E_USAGE: budgetUsd must be at least $0.000001, got " + String(budgetUsd));
  }
  return {
    budget_usd: round6(budgetMicros / 1_000_000),
    budget_micros: budgetMicros,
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
  const candidates: Array<{ endOffset: number; json: string; parsed: Record<string, unknown> }> = [];

  const tryExtractFromBrace = (text: string, start: number, baseOffset: number): number => {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const slice = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              candidates.push({ endOffset: baseOffset + i + 1, json: slice, parsed: parsed as Record<string, unknown> });
              return i;
            }
          } catch {
            return start;
          }
        }
      }
    }
    return start;
  };

  const scanBalancedObjects = (text: string, baseOffset: number) => {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "{") {
        i = tryExtractFromBrace(text, i, baseOffset);
      }
    }
  };

  const hasReviewSchemaKey = (obj: Record<string, unknown>): boolean =>
    "declared_verdict" in obj ||
    "verdict" in obj ||
    "decision" in obj ||
    "findings" in obj ||
    "blockers" in obj ||
    "adjudicated_findings" in obj;
  const pickLast = (list: typeof candidates) => {
    if (list.length === 0) return null;
    const sorted = [...list].sort((a, b) => a.endOffset - b.endOffset);
    return sorted[sorted.length - 1]!;
  };

  const fenceRe = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(raw)) !== null) {
    const innerStart = m.index + m[0].indexOf(m[1]!);
    scanBalancedObjects(m[1]!, innerStart);
  }
  const fencedCandidates = [...candidates];
  candidates.length = 0;
  scanBalancedObjects(raw, 0);
  const rawCandidates = [...candidates];

  const best =
    pickLast(fencedCandidates.filter((c) => hasReviewSchemaKey(c.parsed))) ??
    pickLast(rawCandidates.filter((c) => hasReviewSchemaKey(c.parsed))) ??
    pickLast(fencedCandidates) ??
    pickLast(rawCandidates);
  if (!best) return null;
  return { json: best.json, parsed: best.parsed };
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
  ledger?: { path: string } | null,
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
      cap_stops: number;
      allowance_stops: number;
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
        cap_stops: 0,
        allowance_stops: 0,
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
  const leaseByIdemp = new Map<string, string>();
  if (existsSync(journalPath)) {
    for (const leaseId of journalCapStops(journalPath)) {
      if (leaseId) capStopLeases.add(leaseId);
    }
  }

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
      if (kind === "reserve" && typeof rec.idempotency_key === "string" && typeof rec.lease_id === "string") {
        leaseByIdemp.set(rec.idempotency_key, rec.lease_id);
      }
      if (kind === "refusal") {
        const refMeterId = typeof rec.meter_id === "string" ? rec.meter_id : "";
        const refReason = typeof rec.reason === "string" ? rec.reason : "";
        if (rec.code === "CAP_STOP") {
          const resolvedLease =
            typeof rec.lease_id === "string"
              ? rec.lease_id
              : typeof rec.idempotency_key === "string"
                ? leaseByIdemp.get(rec.idempotency_key)
                : undefined;
          capStopLeases.add(resolvedLease ?? "CAP_STOP");
          if (refMeterId) getMeter(refMeterId).cap_stops++;
        } else if (
          (rec.code === "E_ALLOWANCE" || rec.code === "DR_ALLOWANCE_STOP") &&
          refReason.includes("slot's allowance")
        ) {
          if (refMeterId) getMeter(refMeterId).allowance_stops++;
        }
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
      cap_stops: m.cap_stops,
      allowance_stops: m.allowance_stops,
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
    ledger_verified: ledger !== null && ledger !== undefined,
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
export function buildToolPolicyBinDirs(
  rootDir: string,
  opts: { realBunBin?: string; realGitBin?: string } = {},
): {
  readonlyStrictDir: string;
  readonlyGstackDir: string;
  verifyBinDir: string;
  claudeReadonlyBashGuard: string;
  claudeGstackBashGuard: string;
  evalProfileSh: string;
  denyBunScript: string;
  denyPythonScript: string;
  gitReadonlyContainerWrapper: string;
  denyGitBlameScript: string;
} {
  const realBun = opts.realBunBin ?? "/usr/local/bin/bun";
  const realGit = opts.realGitBin ?? "/usr/bin/git";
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

  const makeGitReadonlyWrapper = (targetGitBin: string) =>
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "REAL_GIT=" + JSON.stringify(targetGitBin),
      'args=("$@")',
      'subcmd=""',
      "i=0",
      'while [ $i -lt ${#args[@]} ]; do',
      '  a="${args[$i]}"',
      '  case "$a" in',
      "    --config-env|--config-env=*|--exec-path|--exec-path=*|--git-dir|--git-dir=*|--work-tree|--work-tree=*)",
      '      echo "E_TOOL_POLICY: unsafe git option $a blocked under standard_readonly_tools" >&2',
      "      exit 126 ;;",
      "    -c)",
      '      next="${args[$((i + 1))]:-}"',
      '      if printf "%s" "$next" | grep -qiE "^(core\\.(fsmonitor|hookspath|sshcommand|pager|editor|attributesfile)|pager\\.|filter\\.|diff\\.|merge\\.|alias\\.|credential\\.|include)"; then',
      '        echo "E_TOOL_POLICY: unsafe git -c option blocked under standard_readonly_tools" >&2',
      "        exit 126",
      "      fi",
      "      i=$((i + 2)); continue ;;",
      "    -c*)",
      '      val="${a#-c}"',
      '      if printf "%s" "$val" | grep -qiE "^(core\\.(fsmonitor|hookspath|sshcommand|pager|editor|attributesfile)|pager\\.|filter\\.|diff\\.|merge\\.|alias\\.|credential\\.|include)"; then',
      '        echo "E_TOOL_POLICY: unsafe attached git -c option blocked under standard_readonly_tools" >&2',
      "        exit 126",
      "      fi",
      "      i=$((i + 1)); continue ;;",
      "    -C|--namespace|--super-prefix) i=$((i + 2)); continue ;;",
      "    -C*|--namespace=*|--super-prefix=*) i=$((i + 1)); continue ;;",
      "    -*) i=$((i + 1)); continue ;;",
      '    *) if [ -z "$subcmd" ]; then subcmd="$a"; fi; i=$((i + 1)); continue ;;',
      "  esac",
      "done",
      'case "$subcmd" in',
      "  diff|show|status|log|merge-base|rev-parse|ls-files|cat-file|branch|describe|shortlog|name-rev|for-each-ref|rev-list)",
      '    for _gv in $(compgen -e GIT_ 2>/dev/null || true); do unset "$_gv" || true; done',
      '    exec "$REAL_GIT" "$@" ;;',
      "  *)",
      '    echo "E_TOOL_POLICY: git $subcmd is disabled under standard_readonly_tools" >&2',
      "    exit 126 ;;",
      "esac",
      "",
    ].join("\n");
  const gitReadonlyWrapper = makeGitReadonlyWrapper(realGit);

  const denyExecScript = (toolName: string) =>
    ["#!/usr/bin/env bash", 'echo "E_TOOL_POLICY: ' + toolName + ' is disabled under standard_readonly_tools" >&2', "exit 126", ""].join("\n");

  const gstackOnlyBunWrapper = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "REAL_BUN=" + JSON.stringify(realBun),
    'if [ $# -eq 1 ] && { [ "$1" = "--version" ] || [ "$1" = "-v" ]; }; then exec "$REAL_BUN" "$@"; fi',
    'target=""',
    'args=("$@")',
    "i=0",
    'while [ $i -lt ${#args[@]} ]; do',
    '  a="${args[$i]}"',
    '  case "$a" in',
    "    --no-env-file|--no-install|--config=/dev/null|--config=NUL) i=$((i + 1)); continue ;;",
    "    --config)",
    '      next="${args[$((i + 1))]:-}"',
    '      if [ "$next" = "/dev/null" ] || [ "$next" = "NUL" ]; then i=$((i + 2)); continue; fi',
    '      echo "E_TOOL_POLICY: bun flag --config $next blocked under standard_readonly_tools" >&2',
    "      exit 126 ;;",
    "    -*)",
    '      echo "E_TOOL_POLICY: bun flag $a is disabled under standard_readonly_tools" >&2',
    "      exit 126 ;;",
    '    *) target="$a"; break ;;',
    "  esac",
    "done",
    'case "$target" in',
    '  ".."|"../"*|*"/.."|*"/../"*)',
    '    echo "E_TOOL_POLICY: bun path traversal blocked under standard_readonly_tools" >&2',
    "    exit 126 ;;",
    "  " + CONTAINER_AGENT_HOME + "/.codex/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.claude/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.local/share/gstack/*)",
    '    if [ -f "$target" ] && [ ! -L "$target" ]; then',
    '      real_target="$(realpath -e "$target" 2>/dev/null || true)"',
    '      case "$real_target" in',
    "        " + CONTAINER_AGENT_HOME + "/.codex/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.claude/skills/gstack/*|" + CONTAINER_AGENT_HOME + "/.local/share/gstack/*)",
    '          exec "$REAL_BUN" "$@" ;;',
    "      esac",
    "    fi ;;",
    "esac",
    'echo "E_TOOL_POLICY: bun verification execution is disabled under standard_readonly_tools" >&2',
    "exit 126",
    "",
  ].join("\n");

  const blockedTools = ["bunx", "node", "npm", "pnpm", "yarn", "npx", "tsc", "eslint", "biome", "vitest", "jest", "pytest", "python", "python3", "python3.10", "python3.11", "python3.12", "python3.13", "cargo", "go"];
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
      'if [ "${1:-}" = "-e" ]; then exec ' + realBun + ' "$@"; fi',
      'if [ -n "${1:-}" ] && [ -f "${1:-}" ] && [[ "${1:-}" != *.test.* ]]; then exec ' + realBun + ' "$@"; fi',
      'if [ -x ./node_modules/.bin/uvu ]; then exec ' + realBun + ' ./node_modules/.bin/uvu "$@"; fi',
      'if [ $# -gt 0 ]; then exec ' + realBun + ' test "$@"; fi',
      "exec " + realBun + " test",
      "",
    ].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-run-typecheck"),
    ["#!/usr/bin/env bash", "set -euo pipefail", "export TMPDIR=/tmp", 'if [ -x ./node_modules/.bin/tsc ]; then exec ' + realBun + ' ./node_modules/.bin/tsc --noEmit "$@"; fi', 'if [ $# -gt 0 ]; then exec ' + realBun + ' build --no-bundle --outdir=/tmp/eval-typecheck-out "$@"; fi', "exit 0", ""].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-run-lint"),
    ["#!/usr/bin/env bash", "set -euo pipefail", "export TMPDIR=/tmp", 'if [ -x ./node_modules/.bin/eslint ]; then exec ' + realBun + ' ./node_modules/.bin/eslint "$@"; fi', 'if [ -x ./node_modules/.bin/biome ]; then exec ./node_modules/.bin/biome check "$@"; fi', 'for f in "$@"; do [ -f "$f" ] && ' + realBun + ' build --no-bundle --outdir=/tmp/eval-lint-out "$f" >/dev/null; done', 'echo "static_syntax_check: ok"', ""].join("\n"),
  );
  writeExec(
    join(verifyBinDir, "eval-git-blame"),
    ["#!/usr/bin/env bash", "set -euo pipefail", 'exec /usr/bin/git blame "$@"', ""].join("\n"),
  );

  const buildClaudeBashGuard = (allowGstackHelpers: boolean): string =>
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "ALLOW_GSTACK=__ALLOW_GSTACK__",
      "SQ=\"'\"",
      "",
      "extract_json_cmd() {",
      "  awk '",
      "    { buf = (NR == 1 ? $0 : buf \"\\n\" $0) }",
      "    END {",
      "      if (!match(buf, /\"command\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\"/)) { print buf; exit }",
      "      i = RSTART + RLENGTH",
      "      n = length(buf)",
      "      out = \"\"",
      "      while (i <= n) {",
      "        ch = substr(buf, i, 1)",
      "        if (ch == \"\\\\\") {",
      "          i++",
      "          if (i > n) break",
      "          nx = substr(buf, i, 1)",
      "          if (nx == \"n\") out = out \"\\n\"",
      "          else if (nx == \"r\") out = out \"\\r\"",
      "          else if (nx == \"t\") out = out \"\\t\"",
      "          else out = out nx",
      "          i++",
      "          continue",
      "        }",
      "        if (ch == \"\\042\") break",
      "        out = out ch",
      "        i++",
      "      }",
      "      print out",
      "    }",
      "  '",
      "}",
      "",
      "extract_segments() {",
      "  awk '",
      "    function flush_buf() {",
      "      gsub(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/, \"\", buf)",
      "      if (buf != \"\") segs[++nseg] = buf",
      "      buf = \"\"",
      "    }",
      "    { s = (NR == 1 ? $0 : s \"\\n\" $0) }",
      "    END {",
      "      n = length(s); i = 1; in_sq = 0; in_dq = 0; esc = 0; pdepth = 0; buf = \"\"; nseg = 0; nsub = 0",
      "      while (i <= n) {",
      "        ch = substr(s, i, 1)",
      "        if (esc) { buf = buf ch; esc = 0; i++; continue }",
      "        if (in_sq) {",
      "          if (ch == \"\\047\") in_sq = 0",
      "          buf = buf ch; i++; continue",
      "        }",
      "        if (ch == \"\\\\\") { buf = buf ch; esc = 1; i++; continue }",
      "        if (ch == \"$\" && substr(s, i, 2) == \"$(\") {",
      "          start = i + 2; j = start; d = 1; sq2 = 0; dq2 = 0; esc2 = 0",
      "          while (j <= n && d > 0) {",
      "            c2 = substr(s, j, 1)",
      "            if (esc2) { esc2 = 0; j++; continue }",
      "            if (sq2) { if (c2 == \"\\047\") sq2 = 0; j++; continue }",
      "            if (c2 == \"\\\\\") { esc2 = 1; j++; continue }",
      "            if (dq2) { if (c2 == \"\\042\") dq2 = 0; j++; continue }",
      "            if (c2 == \"\\047\") { sq2 = 1; j++; continue }",
      "            if (c2 == \"\\042\") { dq2 = 1; j++; continue }",
      "            if (c2 == \"(\") d++",
      "            else if (c2 == \")\") d--",
      "            j++",
      "          }",
      "          inner = (d == 0 ? substr(s, start, j - start - 1) : substr(s, start))",
      "          subs[++nsub] = inner",
      "          buf = buf substr(s, i, j - i)",
      "          i = j; continue",
      "        }",
      "        if (ch == \"\\140\") {",
      "          start = i + 1; j = start; esc2 = 0",
      "          while (j <= n) {",
      "            c2 = substr(s, j, 1)",
      "            if (esc2) { esc2 = 0; j++; continue }",
      "            if (c2 == \"\\\\\") { esc2 = 1; j++; continue }",
      "            if (c2 == \"\\140\") { j++; break }",
      "            j++",
      "          }",
      "          inner = substr(s, start, j - start - (substr(s, j - 1, 1) == \"\\140\" ? 1 : 0))",
      "          subs[++nsub] = inner",
      "          buf = buf substr(s, i, j - i)",
      "          i = j; continue",
      "        }",
      "        if (in_dq) {",
      "          if (ch == \"\\042\") in_dq = 0",
      "          buf = buf ch; i++; continue",
      "        }",
      "        if (ch == \"\\047\") { in_sq = 1; buf = buf ch; i++; continue }",
      "        if (ch == \"\\042\") { in_dq = 1; buf = buf ch; i++; continue }",
      "        if ((ch == \"<\" || ch == \">\") && substr(s, i + 1, 1) == \"(\") {",
      "          start = i + 2; j = start; d = 1; sq2 = 0; dq2 = 0; esc2 = 0",
      "          while (j <= n && d > 0) {",
      "            c2 = substr(s, j, 1)",
      "            if (esc2) { esc2 = 0; j++; continue }",
      "            if (sq2) { if (c2 == \"\\047\") sq2 = 0; j++; continue }",
      "            if (c2 == \"\\\\\") { esc2 = 1; j++; continue }",
      "            if (dq2) { if (c2 == \"\\042\") dq2 = 0; j++; continue }",
      "            if (c2 == \"\\047\") { sq2 = 1; j++; continue }",
      "            if (c2 == \"\\042\") { dq2 = 1; j++; continue }",
      "            if (c2 == \"(\") d++",
      "            else if (c2 == \")\") d--",
      "            j++",
      "          }",
      "          inner = (d == 0 ? substr(s, start, j - start - 1) : substr(s, start))",
      "          subs[++nsub] = inner",
      "          buf = buf substr(s, i, j - i)",
      "          i = j; continue",
      "        }",
      "        if (ch == \"#\" && (i == 1 || substr(s, i - 1, 1) ~ /[ \\t\\r\\n;|&(]/)) {",
      "          while (i <= n && substr(s, i, 1) != \"\\n\") i++",
      "          continue",
      "        }",
      "        if (ch == \"(\") { pdepth++; buf = buf ch; i++; continue }",
      "        if (ch == \")\") { if (pdepth > 0) pdepth--; buf = buf ch; i++; continue }",
      "        if (pdepth == 0) {",
      "          if (ch == \";\" || ch == \"\\n\") { flush_buf(); i++; continue }",
      "          if (ch == \"|\") { if (substr(s, i + 1, 1) == \"|\") i++; flush_buf(); i++; continue }",
      "          if (ch == \"&\") {",
      "            prevc = (i > 1 ? substr(s, i - 1, 1) : \"\")",
      "            nextc = (i < n ? substr(s, i + 1, 1) : \"\")",
      "            if (nextc == \"&\") { i += 2; flush_buf(); continue }",
      "            if (prevc == \">\" || prevc == \"<\" || nextc == \">\") { buf = buf ch; i++; continue }",
      "            flush_buf(); i++; continue",
      "          }",
      "        }",
      "        buf = buf ch; i++",
      "      }",
      "      flush_buf()",
      "      for (k = 1; k <= nseg; k++) print segs[k]",
      "      for (k = 1; k <= nsub; k++) print subs[k]",
      "    }",
      "  '",
      "}",
      "",
      "extract_first_shell_word() {",
      "  awk '",
      "    { s = (NR == 1 ? $0 : s \"\\n\" $0) }",
      "    END {",
      "      sub(/^[ \\t\\r\\n]+/, \"\", s)",
      "      n = length(s); i = 1; in_sq = 0; in_dq = 0; esc = 0; out = \"\"",
      "      while (i <= n) {",
      "        ch = substr(s, i, 1)",
      "        if (esc) { out = out ch; esc = 0; i++; continue }",
      "        if (in_sq) { if (ch == \"\\047\") { in_sq = 0; i++; continue } out = out ch; i++; continue }",
      "        if (in_dq) {",
      "          if (ch == \"\\\\\" && i < n) {",
      "            nx = substr(s, i + 1, 1)",
      "            if (nx == \"\\042\" || nx == \"\\\\\" || nx == \"$\" || nx == \"\\140\") { out = out nx; i += 2; continue }",
      "          }",
      "          if (ch == \"\\042\") { in_dq = 0; i++; continue }",
      "          out = out ch; i++; continue",
      "        }",
      "        if (ch == \"\\\\\") { esc = 1; i++; continue }",
      "        if (ch == \"\\047\") { in_sq = 1; i++; continue }",
      "        if (ch == \"\\042\") { in_dq = 1; i++; continue }",
      "        if (ch ~ /[ \\t\\r\\n]/) break",
      "        out = out ch; i++",
      "      }",
      "      print out",
      "    }",
      "  '",
      "}",
      "",
      "extract_find_execs() {",
      "  awk '",
      "    { s = (NR == 1 ? $0 : s \" \" $0) }",
      "    END {",
      "      n = length(s); i = 1; tok = \"\"; in_sq = 0; in_dq = 0; esc = 0; nt = 0",
      "      while (i <= n) {",
      "        ch = substr(s, i, 1)",
      "        if (esc) { tok = tok ch; esc = 0; i++; continue }",
      "        if (in_sq) { if (ch == \"\\047\") in_sq = 0; tok = tok ch; i++; continue }",
      "        if (in_dq) { if (ch == \"\\042\") in_dq = 0; tok = tok ch; i++; continue }",
      "        if (ch == \"\\\\\") { esc = 1; tok = tok ch; i++; continue }",
      "        if (ch == \"\\047\") { in_sq = 1; tok = tok ch; i++; continue }",
      "        if (ch == \"\\042\") { in_dq = 1; tok = tok ch; i++; continue }",
      "        if (ch ~ /[ \\t\\r\\n]/) { if (tok != \"\") { toks[++nt] = tok; tok = \"\" } i++; continue }",
      "        tok = tok ch; i++",
      "      }",
      "      if (tok != \"\") toks[++nt] = tok",
      "      for (k = 1; k <= nt; k++) {",
      "        if (toks[k] == \"-exec\" || toks[k] == \"-execdir\" || toks[k] == \"-ok\" || toks[k] == \"-okdir\") {",
      "          body = \"\"",
      "          for (m = k + 1; m <= nt; m++) {",
      "            if (toks[m] == \";\" || toks[m] == \"\\\\;\" || toks[m] == \"+\") { k = m; break }",
      "            body = (body == \"\" ? toks[m] : body \" \" toks[m])",
      "            k = m",
      "          }",
      "          if (body != \"\") print body",
      "        }",
      "      }",
      "    }",
      "  '",
      "}",
      "",
      "split_shell_words() {",
      "  awk -v sq=\"$SQ\" '",
      "    BEGIN { RS = \"\" }",
      "    {",
      "      s = $0; n = length(s); cur = \"\"; inw = 0; q = \"\"; esc = 0",
      "      for (i = 1; i <= n; i++) {",
      "        ch = substr(s, i, 1)",
      "        if (esc) { cur = cur ch; inw = 1; esc = 0; continue }",
      "        if (q == sq) { if (ch == sq) q = \"\"; else { cur = cur ch; inw = 1 }; continue }",
      "        if (q == \"\\\"\") {",
      "          if (ch == \"\\\\\" && i < n) {",
      "            nx = substr(s, i + 1, 1)",
      "            if (nx == \"\\\"\" || nx == \"\\\\\" || nx == \"$\" || nx == \"`\") { cur = cur nx; inw = 1; i++; continue }",
      "          }",
      "          if (ch == \"\\\"\") q = \"\"; else { cur = cur ch; inw = 1 }",
      "          continue",
      "        }",
      "        if (ch == \"\\\\\") { esc = 1; inw = 1; continue }",
      "        if (ch == sq || ch == \"\\\"\") { q = ch; inw = 1; continue }",
      "        if (ch ~ /[ \\t\\r\\n]/) { if (inw) { print cur; cur = \"\"; inw = 0 }; continue }",
      "        cur = cur ch; inw = 1",
      "      }",
      "      if (inw) print cur",
      "    }",
      "  '",
      "}",
      "",
      "DANGEROUS_ENV_RE='^(GIT_[A-Za-z0-9_]*|LD_PRELOAD|LD_LIBRARY_PATH|BASH_ENV|ENV|CDPATH|IFS|NODE_OPTIONS|BUN_CONFIG_[A-Za-z0-9_]*|PYTHONPATH|PYTHONSTARTUP)='",
      "",
      "BLOCKED_RE='(^|[[:space:]])((/eval-tools/bin/)?(eval-run-(tests|typecheck|lint)|eval-git-blame)([[:space:]]|$)|(/usr/bin/|/usr/lib/git-core/)?git-blame([[:space:]]|$)|(/usr/bin/|/usr/lib/git-core/)?git([[:space:]]+.*)?[[:space:]]+(--git-dir|--work-tree|--exec-path|--config-env)(=|[[:space:]]|$)|(/usr/bin/|/usr/lib/git-core/)?git([[:space:]]+(-[a-zA-Z0-9._/=:-]+|--[a-zA-Z0-9._/=:-]+|-C[[:space:]]+[^[:space:]]+|-c[[:space:]]+[^[:space:]]+|--git-dir[[:space:]]+[^[:space:]]+|--work-tree[[:space:]]+[^[:space:]]+|--exec-path[[:space:]]+[^[:space:]]+|--config-env[[:space:]]+[^[:space:]]+))*[[:space:]]+(blame|checkout|worktree|reset|clean|commit|apply|am|cherry-pick)([[:space:]]|$)|(/eval-tools/bin/|/usr/local/bin/)?bunx([[:space:]]|$)|npx([[:space:]]|$)|npm[[:space:]]+(test|run)([[:space:]]|$)|pnpm[[:space:]]+(test|run)([[:space:]]|$)|yarn[[:space:]]+(test|run)([[:space:]]|$)|(\\./node_modules/\\.bin/|/usr/local/bin/)?(tsc|eslint|biome|vitest|jest|ava|uvu|tsx|pytest)([[:space:]]|$)|cargo([[:space:]]|$)|go[[:space:]]+(test|run|build|vet)([[:space:]]|$))'",
      "",
      "check_sed_segment() {",
      "  local seg=\"$1\"",
      "  local -a stoks=()",
      "  local line",
      "  while IFS= read -r line; do stoks+=(\"$line\"); done < <(printf '%s' \"$seg\" | split_shell_words)",
      "  local argc=${#stoks[@]}",
      "  local idx=1",
      "  local -a scripts=()",
      "  local end_opts=0",
      "  while [ \"$idx\" -lt \"$argc\" ]; do",
      "    local a=\"${stoks[$idx]}\"",
      "    if [ \"$end_opts\" -eq 0 ]; then",
      "      case \"$a\" in",
      "        --) end_opts=1; idx=$((idx + 1)); continue ;;",
      "        -n|--quiet|--silent|-E|-r|--regexp-extended|--sandbox|--posix) idx=$((idx + 1)); continue ;;",
      "        -e|--expression)",
      "          idx=$((idx + 1))",
      "          if [ \"$idx\" -ge \"$argc\" ]; then echo \"E_TOOL_POLICY: malformed sed -e blocked\" >&2; exit 2; fi",
      "          scripts+=(\"${stoks[$idx]}\")",
      "          idx=$((idx + 1)); continue ;;",
      "        --expression=*)",
      "          scripts+=(\"${a#--expression=}\")",
      "          idx=$((idx + 1)); continue ;;",
      "        -*)",
      "          echo \"E_TOOL_POLICY: unsafe sed flag $a blocked under standard_readonly_tools\" >&2",
      "          exit 2 ;;",
      "      esac",
      "    fi",
      "    if [ \"${#scripts[@]}\" -eq 0 ]; then",
      "      scripts+=(\"$a\")",
      "    fi",
      "    idx=$((idx + 1))",
      "  done",
      "  if [ \"${#scripts[@]}\" -eq 0 ]; then",
      "    echo \"E_TOOL_POLICY: sed without safe script blocked under standard_readonly_tools\" >&2",
      "    exit 2",
      "  fi",
      "  local sc",
      "  for sc in \"${scripts[@]}\"; do",
      "    if ! printf '%s' \"$sc\" | grep -qE '^[0-9$,!:+~;[:space:]]*[pqd=l][0-9$,!:+~;[:space:]pqd=l]*$'; then",
      "      echo \"E_TOOL_POLICY: non-readonly sed script blocked under standard_readonly_tools\" >&2",
      "      exit 2",
      "    fi",
      "  done",
      "  return 0",
      "}",
      "",
      "check_shell_segment() {",
      "  local seg=\"$1\"",
      "  local depth=\"$2\"",
      "  local -a shtoks=()",
      "  local line",
      "  while IFS= read -r line; do shtoks+=(\"$line\"); done < <(printf '%s' \"$seg\" | split_shell_words)",
      "  local argc=${#shtoks[@]}",
      "  if [ \"$argc\" -eq 2 ] && { [ \"${shtoks[1]}\" = \"--version\" ] || [ \"${shtoks[1]}\" = \"-v\" ]; }; then",
      "    return 0",
      "  fi",
      "  local idx=1",
      "  local found_c=0",
      "  while [ \"$idx\" -lt \"$argc\" ]; do",
      "    local a=\"${shtoks[$idx]}\"",
      "    case \"$a\" in",
      "      --) idx=$((idx + 1)); break ;;",
      "      -o|+o) idx=$((idx + 2)); continue ;;",
      "      --login|--noprofile|--norc|--posix|--verbose|--restricted) idx=$((idx + 1)); continue ;;",
      "      +*) idx=$((idx + 1)); continue ;;",
      "      -*)",
      "        case \"$a\" in",
      "          *c*) found_c=1; idx=$((idx + 1)); break ;;",
      "          *) idx=$((idx + 1)); continue ;;",
      "        esac ;;",
      "      *) break ;;",
      "    esac",
      "  done",
      "  if [ \"$found_c\" -eq 1 ]; then",
      "    if [ \"$idx\" -lt \"$argc\" ] && [ \"${shtoks[$idx]}\" = \"--\" ]; then idx=$((idx + 1)); fi",
      "    if [ \"$idx\" -lt \"$argc\" ]; then",
      "      check_cmd \"${shtoks[$idx]}\" $((depth + 1))",
      "      return 0",
      "    fi",
      "  fi",
      "  echo \"E_TOOL_POLICY: shell script or stdin execution blocked under standard_readonly_tools\" >&2",
      "  exit 2",
      "}",
      "",
      "check_bun_segment() {",
      "  local rest=\"$1\"",
      "  local -a btoks=()",
      "  read -r -a btoks <<< \"$rest\" || true",
      "  local argc=${#btoks[@]}",
      "  if [ \"$argc\" -le 1 ]; then return 0; fi",
      "  if [ \"$argc\" -eq 2 ] && { [ \"${btoks[1]}\" = \"--version\" ] || [ \"${btoks[1]}\" = \"-v\" ] || [ \"${btoks[1]}\" = \"--help\" ] || [ \"${btoks[1]}\" = \"-h\" ]; }; then",
      "    return 0",
      "  fi",
      "  if [ \"$ALLOW_GSTACK\" != \"1\" ]; then",
      "    echo \"E_TOOL_POLICY: bun verification command blocked under standard_readonly_tools\" >&2",
      "    exit 2",
      "  fi",
      "  local idx=1",
      "  local target=\"\"",
      "  while [ \"$idx\" -lt \"$argc\" ]; do",
      "    local a=\"${btoks[$idx]}\"",
      "    case \"$a\" in",
      "      --no-env-file|--no-install|--config=/dev/null|--config=NUL) idx=$((idx + 1)); continue ;;",
      "      --config)",
      "        local nx=\"${btoks[$((idx + 1))]:-}\"",
      "        if [ \"$nx\" = \"/dev/null\" ] || [ \"$nx\" = \"NUL\" ]; then idx=$((idx + 2)); continue; fi",
      "        echo \"E_TOOL_POLICY: bun flag --config $nx blocked under standard_readonly_tools\" >&2",
      "        exit 2 ;;",
      "      -*)",
      "        echo \"E_TOOL_POLICY: bun flag $a blocked under standard_readonly_tools\" >&2",
      "        exit 2 ;;",
      "      *) target=\"$a\"; break ;;",
      "    esac",
      "  done",
      "  if [ -z \"$target\" ]; then",
      "    echo \"E_TOOL_POLICY: bun verification command blocked under standard_readonly_tools\" >&2",
      "    exit 2",
      "  fi",
      "  case \"$target\" in",
      "    \"..\"|\"../\"*|*\"/..\"|*\"/../\"*)",
      "      echo \"E_TOOL_POLICY: bun path traversal blocked under standard_readonly_tools\" >&2",
      "      exit 2 ;;",
      "  esac",
      "  if printf '%s' \"$target\" | grep -qE '^__AGENT_HOME__/(\\.(claude|codex)/skills|\\.local/share)/gstack/[A-Za-z0-9._/@:+-]+$'; then",
      "    return 0",
      "  fi",
      "  echo \"E_TOOL_POLICY: bun target $target blocked under standard_readonly_tools\" >&2",
      "  exit 2",
      "}",
      "",
      "check_cmd() {",
      "  local input=\"$1\"",
      "  local depth=\"$2\"",
      "  if [ \"$depth\" -gt 8 ]; then",
      "    echo \"E_TOOL_POLICY: excessive shell nesting blocked under standard_readonly_tools\" >&2",
      "    exit 2",
      "  fi",
      "  local seg",
      "  while IFS= read -r seg; do",
      "    seg=\"$(printf '%s' \"$seg\" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')\"",
      "    [ -z \"$seg\" ] && continue",
      "    local cur=\"$seg\"",
      "    local strip_guard=0",
      "    local recursed=0",
      "    while [ \"$strip_guard\" -lt 10 ]; do",
      "      strip_guard=$((strip_guard + 1))",
      "      local no_redir",
      "      no_redir=\"$(printf '%s' \"$cur\" | sed -E 's~([[:space:]]+([0-9]*[<>]&?[0-9-]*|[0-9]*>>?[[:space:]]*[^[:space:]]+))+$~~')\"",
      "      if [[ \"$no_redir\" == \"(\"*\")\"* ]] && [[ \"$no_redir\" == *\")\" ]]; then",
      "        check_cmd \"${no_redir:1:${#no_redir}-2}\" $((depth + 1))",
      "        recursed=1",
      "        break",
      "      fi",
      "      if [[ \"$no_redir\" == \"{ \"*\"}\" ]]; then",
      "        check_cmd \"${no_redir:2:${#no_redir}-3}\" $((depth + 1))",
      "        recursed=1",
      "        break",
      "      fi",
      "      local next_cur=\"$cur\"",
      "      if printf '%s' \"$cur\" | grep -qE '^(!|\\{|if|then|elif|else|do|while|until)[[:space:]]+'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^(!|\\{|if|then|elif|else|do|while|until)[[:space:]]+~~')\"",
      "      elif printf '%s' \"$cur\" | grep -qE \"^[A-Za-z_][A-Za-z0-9_]*=(\\\"[^\\\"]*\\\"|${SQ}[^${SQ}]*${SQ}|[^[:space:]]*)[[:space:]]+\"; then",
      "        if printf '%s' \"$cur\" | grep -qiE \"$DANGEROUS_ENV_RE\"; then",
      "          echo \"E_TOOL_POLICY: unsafe environment override blocked under standard_readonly_tools\" >&2",
      "          exit 2",
      "        fi",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E \"s~^[A-Za-z_][A-Za-z0-9_]*=(\\\"[^\\\"]*\\\"|${SQ}[^${SQ}]*${SQ}|[^[:space:]]*)[[:space:]]+~~\")\"",
      "      elif printf '%s' \"$cur\" | grep -qE '^(/usr/bin/|/bin/)?(env|exec|nohup)([[:space:]]+-[a-zA-Z0-9=]+)*[[:space:]]+'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^(/usr/bin/|/bin/)?(env|exec|nohup)([[:space:]]+-[a-zA-Z0-9=]+)*[[:space:]]+~~')\"",
      "      elif printf '%s' \"$cur\" | grep -qE '^command[[:space:]]+' && ! printf '%s' \"$cur\" | grep -qE '^command[[:space:]]+-[vV]([[:space:]]|$)'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^command([[:space:]]+-p)?[[:space:]]+~~')\"",
      "      elif printf '%s' \"$cur\" | grep -qE '^(/usr/bin/)?time([[:space:]]+-p)?[[:space:]]+'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^(/usr/bin/)?time([[:space:]]+-p)?[[:space:]]+~~')\"",
      "      elif printf '%s' \"$cur\" | grep -qE '^(/usr/bin/)?nice([[:space:]]+(-n[[:space:]]*[0-9-]+|-[0-9]+))?[[:space:]]+'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^(/usr/bin/)?nice([[:space:]]+(-n[[:space:]]*[0-9-]+|-[0-9]+))?[[:space:]]+~~')\"",
      "      elif printf '%s' \"$cur\" | grep -qE '^(/usr/bin/)?timeout([[:space:]]+(-[a-zA-Z]+[[:space:]]+[^[:space:]]+|--[a-zA-Z0-9=-]+))*[[:space:]]+[0-9.]+[smhd]?[[:space:]]+'; then",
      "        next_cur=\"$(printf '%s' \"$cur\" | sed -E 's~^(/usr/bin/)?timeout([[:space:]]+(-[a-zA-Z]+[[:space:]]+[^[:space:]]+|--[a-zA-Z0-9=-]+))*[[:space:]]+[0-9.]+[smhd]?[[:space:]]+~~')\"",
      "      fi",
      "      if [ \"$next_cur\" = \"$cur\" ]; then break; fi",
      "      cur=\"$next_cur\"",
      "    done",
      "    [ \"$recursed\" -eq 1 ] && continue",
      "    if printf '%s' \"$cur\" | grep -qE '^(/usr/bin/)?xargs([[:space:]]|$)'; then",
      "      local xrest",
      "      xrest=\"$(printf '%s' \"$cur\" | sed -E 's~^(/usr/bin/)?xargs([[:space:]]+(--?[a-zA-Z0-9=-]+|-[nPLI][[:space:]]+[^[:space:]]+))*[[:space:]]*~~')\"",
      "      if [ -n \"$xrest\" ]; then check_cmd \"$xrest\" $((depth + 1)); fi",
      "      continue",
      "    fi",
      "    if printf '%s' \"$cur\" | grep -qE '^(/usr/bin/)?find([[:space:]]|$)' && printf '%s' \"$cur\" | grep -qE '[[:space:]]-(exec|execdir|ok|okdir)([[:space:]]|$)'; then",
      "      local fbody",
      "      while IFS= read -r fbody; do",
      "        [ -n \"$fbody\" ] && check_cmd \"$fbody\" $((depth + 1))",
      "      done < <(printf '%s' \"$cur\" | extract_find_execs)",
      "      continue",
      "    fi",
      "    if printf '%s' \"$cur\" | grep -qE \"^[\\\"${SQ}]?(/usr/bin/|/bin/)?(bash|sh|dash|zsh)[\\\"${SQ}]?([[:space:]]|$)\"; then",
      "      check_shell_segment \"$cur\" \"$depth\"",
      "      continue",
      "    fi",
      "    if printf '%s' \"$cur\" | grep -qE '^(source|\\.)([[:space:]]|$)'; then",
      "      echo \"E_TOOL_POLICY: shell sourcing blocked under standard_readonly_tools\" >&2",
      "      exit 2",
      "    fi",
      "    if printf '%s' \"$cur\" | grep -qE '^eval([[:space:]]|$)'; then",
      "      local eval_rest eval_joined ew",
      "      eval_rest=\"$(printf '%s' \"$cur\" | sed -E 's~^eval([[:space:]]+--)?[[:space:]]*~~')\"",
      "      eval_joined=\"\"",
      "      while IFS= read -r ew; do",
      "        eval_joined=\"${eval_joined:+${eval_joined} }${ew}\"",
      "      done < <(printf '%s' \"$eval_rest\" | split_shell_words)",
      "      if [ -n \"$eval_rest\" ]; then check_cmd \"$eval_rest\" $((depth + 1)); fi",
      "      if [ -n \"$eval_joined\" ] && [ \"$eval_joined\" != \"$eval_rest\" ]; then check_cmd \"$eval_joined\" $((depth + 1)); fi",
      "      continue",
      "    fi",
      "    local norm",
      "    norm=\"$(printf '%s' \"$cur\" | sed -E \"s~^[\\\"${SQ}]([^[:space:]\\\"${SQ}]+)[\\\"${SQ}]~\\1~\" | sed -E \"s~([[:space:]])[\\\"${SQ}]([A-Za-z0-9._/@:+-]+)[\\\"${SQ}]([[:space:]]|$)~\\1\\2\\3~g\")\"",
      "    if [ \"$ALLOW_GSTACK\" != \"1\" ]; then",
      "      if printf '%s' \"$norm\" | grep -qE '(^|[[:space:]/])(\\.(claude|codex)/skills/gstack/|\\.local/share/gstack/|gstack-[a-z0-9_-]+)'; then",
      "        echo \"E_TOOL_POLICY: gstack helper blocked under non-gstack arm\" >&2",
      "        exit 2",
      "      fi",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE '^(/eval-tools/bin/|/usr/local/bin/)?bun([[:space:]]|$)'; then",
      "      check_bun_segment \"$norm\"",
      "      continue",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE '^(/usr/bin/|/bin/)?sed([[:space:]]|$)'; then",
      "      check_sed_segment \"$cur\"",
      "      continue",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE '^(/usr/bin/|/bin/)?(rg|grep|egrep|fgrep|cat|head|tail|nl|ls|find|which|command[[:space:]]+-v|echo|printf)([[:space:]]|$)'; then",
      "      continue",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE '^(/usr/bin/)?python(3(\\.[0-9]+)?)?([[:space:]]|$)'; then",
      "      if ! printf '%s' \"$norm\" | grep -qE '^(/usr/bin/)?python(3(\\.[0-9]+)?)?[[:space:]]+(-V|--version)$'; then",
      "        echo \"E_TOOL_POLICY: python execution blocked under standard_readonly_tools\" >&2",
      "        exit 2",
      "      fi",
      "      continue",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE '^(/usr/local/bin/|/usr/bin/)?node([[:space:]]|$)'; then",
      "      if ! printf '%s' \"$norm\" | grep -qE '^(/usr/local/bin/|/usr/bin/)?node[[:space:]]+(-v|--version)$'; then",
      "        echo \"E_TOOL_POLICY: node execution blocked under standard_readonly_tools\" >&2",
      "        exit 2",
      "      fi",
      "      continue",
      "    fi",
      "    if printf '%s' \"$norm\" | grep -qE \"$BLOCKED_RE\"; then",
      "      echo \"E_TOOL_POLICY: verification command blocked under standard_readonly_tools\" >&2",
      "      exit 2",
      "    fi",
      "  done < <(printf '%s' \"$input\" | extract_segments)",
      "}",
      "",
      "cmd=\"$(extract_json_cmd)\"",
      "check_cmd \"$cmd\" 0",
      "exit 0",
      "",
    ]
      .join("\n")
      .replace(/__ALLOW_GSTACK__/g, allowGstackHelpers ? "1" : "0")
      .replace(/__AGENT_HOME__/g, CONTAINER_AGENT_HOME);

  const claudeReadonlyBashGuard = join(absRoot, "readonly-bash-guard.sh");
  const claudeGstackBashGuard = join(absRoot, "readonly-gstack-bash-guard.sh");
  writeExec(claudeReadonlyBashGuard, buildClaudeBashGuard(false));
  writeExec(claudeGstackBashGuard, buildClaudeBashGuard(true));

  const evalProfileSh = join(absRoot, "00-eval-tools.sh");
  writeExec(evalProfileSh, "export PATH=\"/eval-tools/bin:$PATH\"\n");
  const denyBunScript = join(readonlyStrictDir, "bun");
  const denyPythonScript = join(readonlyStrictDir, "python3");
  const gitReadonlyContainerWrapper = join(absRoot, "git-readonly-container-wrapper.sh");
  const denyGitBlameScript = join(absRoot, "deny-git-blame.sh");
  writeExec(gitReadonlyContainerWrapper, makeGitReadonlyWrapper("/usr/lib/git-core/git"));
  writeExec(denyGitBlameScript, denyExecScript("git-blame"));

  return {
    readonlyStrictDir,
    readonlyGstackDir,
    verifyBinDir,
    claudeReadonlyBashGuard,
    claudeGstackBashGuard,
    evalProfileSh,
    denyBunScript,
    denyPythonScript,
    gitReadonlyContainerWrapper,
    denyGitBlameScript,
  };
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

const DANGEROUS_SHELL_ENV_RE =
  /^(?:GIT_[A-Za-z0-9_]*|LD_PRELOAD|LD_LIBRARY_PATH|BASH_ENV|ENV|CDPATH|IFS|NODE_OPTIONS|BUN_CONFIG_[A-Za-z0-9_]*|PYTHONPATH|PYTHONSTARTUP)=/i;

const SEGMENT_VERIFICATION_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*)(?:(?:env|command|exec)\s+)*(?:(?:\/eval-tools\/bin\/)?(?:eval-run-(?:tests|typecheck|lint)|eval-git-blame)\b|(?:\/usr\/bin\/|\/usr\/lib\/git-core\/)?git-blame\b|(?:\/usr\/bin\/|\/usr\/lib\/git-core\/)?git(?:\s+.*)?\s+(?:--git-dir|--work-tree|--exec-path|--config-env)(?:=|\s|$)|(?:\/usr\/bin\/|\/usr\/lib\/git-core\/)?git(?:\s+(?:-[a-zA-Z0-9._/=:-]+|--[a-zA-Z0-9._/=:-]+|-C\s+\S+|-c\s+\S+|--git-dir\s+\S+|--work-tree\s+\S+|--exec-path\s+\S+|--config-env\s+\S+))*\s+(?:blame|checkout|worktree|reset|clean|commit|apply|am|cherry-pick)\b|(?:\/eval-tools\/bin\/|\/usr\/local\/bin\/)?bun(?:\s+(?!(?:--version|-v|--help|-h)(?:\s|$))\S+)|(?:\/eval-tools\/bin\/|\/usr\/local\/bin\/)?bunx\b|(?:\/usr\/local\/bin\/|\.\/node_modules\/\.bin\/)?(?:tsc|eslint|biome|vitest|jest|ava|uvu|tsx|pytest)(?:\s|$)|npm\s+(?:test|run)\b|pnpm\s+(?:test|run)\b|yarn\s+(?:test|run)\b|npx\b|(?:\/usr\/local\/bin\/|\/usr\/bin\/)?node\s+(?!-(?:v|-version)\b)|(?:\/usr\/bin\/)?python(?:3(?:\.\d+)?)?\s+(?!-(?:V|-version)\b)|cargo\s+(?:test|run|check|clippy)\b|go\s+(?:test|run|build|vet)\b)/i;

const GSTACK_HELPER_ALLOWED_PREFIXES: readonly string[] = [
  CONTAINER_AGENT_HOME + "/.claude/skills/gstack/",
  CONTAINER_AGENT_HOME + "/.codex/skills/gstack/",
  CONTAINER_AGENT_HOME + "/.local/share/gstack/",
];

const SEGMENT_GSTACK_BUN_RE = new RegExp(
  "^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*)(?:\\/(?:eval-tools|usr\\/local)\\/bin\\/)?bun(?:\\s+(?:--no-env-file|--no-install|--config=(?:\\/dev\\/null|NUL)|--config\\s+(?:\\/dev\\/null|NUL)))*\\s+(" +
    CONTAINER_AGENT_HOME.replace(/\//g, "\\/") +
    "\\/(?:\\.(?:claude|codex)\\/skills|\\.local\\/share)\\/gstack\\/[A-Za-z0-9._\\/@:+-]+)(?:\\s+.*)?$",
);

const SEGMENT_READONLY_SEARCH_RE = /^(?:(?:\/usr\/bin\/|\/bin\/)?(?:rg|grep|egrep|fgrep|cat|head|tail|nl|ls|find|which|echo|printf)|command\s+-v)\b/i;

function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: string | null = null;
  let esc = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (esc) { cur += ch; inWord = true; esc = false; continue; }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else { cur += ch; inWord = true; }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length) {
        const nx = input[i + 1]!;
        if (nx === '"' || nx === "\\" || nx === "$" || nx === "`") {
          cur += nx;
          inWord = true;
          i++;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else { cur += ch; inWord = true; }
      continue;
    }
    if (ch === "\\") { esc = true; inWord = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    if (/\s/.test(ch)) {
      if (inWord) { words.push(cur); cur = ""; inWord = false; }
      continue;
    }
    cur += ch;
    inWord = true;
  }
  if (inWord) words.push(cur);
  return words;
}

function isAllowedGstackBunSegment(seg: string): boolean {
  if (/(?:\$\(|`|<\(|>\(|[;|&\r\n])/.test(seg)) return false;
  const m = SEGMENT_GSTACK_BUN_RE.exec(seg.trim());
  if (!m) return false;
  const target = m[1]!;
  if (target.includes("\0") || target.includes("\\") || target.split("/").includes("..")) return false;
  const normalized = posix.normalize(target);
  return GSTACK_HELPER_ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix) && normalized.length > prefix.length);
}

function extractShellSegmentsAndSubstitutions(raw: string): { segments: string[]; substitutions: string[] } {
  const segments: string[] = [];
  const substitutions: string[] = [];
  let buf = "";
  let inSq = false;
  let inDq = false;
  let esc = false;
  let parenDepth = 0;

  const flush = () => {
    const t = buf.trim();
    if (t) segments.push(t);
    buf = "";
  };

  const scanBalancedParens = (startIdx: number): { inner: string; endIdx: number } => {
    let j = startIdx;
    let d = 1;
    let sq2 = false;
    let dq2 = false;
    let esc2 = false;
    while (j < raw.length && d > 0) {
      const c2 = raw[j]!;
      if (esc2) { esc2 = false; j++; continue; }
      if (sq2) { if (c2 === "'") sq2 = false; j++; continue; }
      if (c2 === "\\") { esc2 = true; j++; continue; }
      if (dq2) { if (c2 === '"') dq2 = false; j++; continue; }
      if (c2 === "'") { sq2 = true; j++; continue; }
      if (c2 === '"') { dq2 = true; j++; continue; }
      if (c2 === "(") d++;
      else if (c2 === ")") d--;
      j++;
    }
    const inner = d === 0 ? raw.slice(startIdx, j - 1) : raw.slice(startIdx);
    return { inner, endIdx: j };
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (esc) { buf += ch; esc = false; continue; }
    if (inSq) {
      if (ch === "'") inSq = false;
      buf += ch;
      continue;
    }
    if (ch === "\\") { buf += ch; esc = true; continue; }
    if (ch === "$" && raw[i + 1] === "(") {
      const { inner, endIdx } = scanBalancedParens(i + 2);
      if (inner.trim()) substitutions.push(inner.trim());
      buf += raw.slice(i, endIdx);
      i = endIdx - 1;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let esc2 = false;
      while (j < raw.length) {
        const c2 = raw[j]!;
        if (esc2) { esc2 = false; j++; continue; }
        if (c2 === "\\") { esc2 = true; j++; continue; }
        if (c2 === "`") { j++; break; }
        j++;
      }
      const hasClose = j > i + 1 && raw[j - 1] === "`";
      const inner = raw.slice(i + 1, hasClose ? j - 1 : j);
      if (inner.trim()) substitutions.push(inner.trim());
      buf += raw.slice(i, j);
      i = j - 1;
      continue;
    }
    if (inDq) {
      if (ch === '"') inDq = false;
      buf += ch;
      continue;
    }
    if (ch === "'") { inSq = true; buf += ch; continue; }
    if (ch === '"') { inDq = true; buf += ch; continue; }
    if ((ch === "<" || ch === ">") && raw[i + 1] === "(") {
      const { inner, endIdx } = scanBalancedParens(i + 2);
      if (inner.trim()) substitutions.push(inner.trim());
      buf += raw.slice(i, endIdx);
      i = endIdx - 1;
      continue;
    }
    if (ch === "#" && (i === 0 || /[ \t\r\n;|&(]/.test(raw[i - 1]!))) {
      while (i < raw.length && raw[i] !== "\n") i++;
      flush();
      continue;
    }
    if (ch === "(") { parenDepth++; buf += ch; continue; }
    if (ch === ")") { if (parenDepth > 0) parenDepth--; buf += ch; continue; }
    if (parenDepth === 0) {
      if (ch === ";" || ch === "\n") { flush(); continue; }
      if (ch === "|") { if (raw[i + 1] === "|") i++; flush(); continue; }
      if (ch === "&") {
        const prev = i > 0 ? raw[i - 1]! : "";
        const next = i + 1 < raw.length ? raw[i + 1]! : "";
        if (next === "&") { i++; flush(); continue; }
        if (prev === ">" || prev === "<" || next === ">") { buf += ch; continue; }
        flush();
        continue;
      }
    }
    buf += ch;
  }
  flush();
  return { segments, substitutions };
}

function isSafeReadonlySedSegment(rawSeg: string): boolean {
  const words = splitShellWords(rawSeg);
  if (words.length < 2) return false;
  const scripts: string[] = [];
  let endOpts = false;
  for (let i = 1; i < words.length; i++) {
    const a = words[i]!;
    if (!endOpts) {
      if (a === "--") { endOpts = true; continue; }
      if (/^(?:-n|--quiet|--silent|-E|-r|--regexp-extended|--sandbox|--posix)$/.test(a)) continue;
      if (a === "-e" || a === "--expression") {
        if (i + 1 >= words.length) return false;
        scripts.push(words[++i]!);
        continue;
      }
      if (a.startsWith("--expression=")) {
        scripts.push(a.slice("--expression=".length));
        continue;
      }
      if (a.startsWith("-")) return false;
    }
    if (scripts.length === 0) scripts.push(a);
  }
  if (scripts.length === 0) return false;
  return scripts.every((sc) => /^[0-9$,!:+~;\s]*(?:[pqd=l]|[0-9$,!:+~;\s])+$/.test(sc));
}

function stripLeadingEnvAndWrappers(rawSeg: string): { cur: string; dangerousEnv: boolean; nestedSubshell: string | null } {
  let cur = rawSeg.trim();
  for (let pass = 0; pass < 10; pass++) {
    const noRedir = cur.replace(/(?:\s+(?:[0-9]*[<>]&?[0-9-]*|[0-9]*>>?\s*\S+))+$/, "").trim();
    if (noRedir.startsWith("(") && noRedir.endsWith(")")) {
      return { cur, dangerousEnv: false, nestedSubshell: noRedir.slice(1, -1) };
    }
    if (noRedir.startsWith("{") && noRedir.endsWith("}") && noRedir.length > 2 && /\s/.test(noRedir[1]!)) {
      return { cur, dangerousEnv: false, nestedSubshell: noRedir.slice(2, -1) };
    }
    let next = cur;
    const kwPrefix = /^(?:!|\{|if|then|elif|else|do|while|until)\s+/.exec(cur);
    const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(cur);
    if (kwPrefix) {
      next = cur.slice(kwPrefix[0].length).trimStart();
    } else if (envAssign) {
      if (DANGEROUS_SHELL_ENV_RE.test(cur)) {
        return { cur, dangerousEnv: true, nestedSubshell: null };
      }
      next = cur.slice(envAssign[0].length).trimStart();
    } else if (/^(?:\/usr\/bin\/|\/bin\/)?(?:env|exec|nohup)(?:\s+-[a-zA-Z0-9=]+)*\s+/.test(cur)) {
      next = cur.replace(/^(?:\/usr\/bin\/|\/bin\/)?(?:env|exec|nohup)(?:\s+-[a-zA-Z0-9=]+)*\s+/, "").trimStart();
    } else if (/^command\s+/.test(cur) && !/^command\s+-[vV](?:\s|$)/.test(cur)) {
      next = cur.replace(/^command(?:\s+-p)?\s+/, "").trimStart();
    } else if (/^(?:\/usr\/bin\/)?time(?:\s+-p)?\s+/.test(cur)) {
      next = cur.replace(/^(?:\/usr\/bin\/)?time(?:\s+-p)?\s+/, "").trimStart();
    } else if (/^(?:\/usr\/bin\/)?nice(?:\s+(?:-n\s*[0-9-]+|-[0-9]+))?\s+/.test(cur)) {
      next = cur.replace(/^(?:\/usr\/bin\/)?nice(?:\s+(?:-n\s*[0-9-]+|-[0-9]+))?\s+/, "").trimStart();
    } else if (/^(?:\/usr\/bin\/)?timeout(?:\s+(?:-[a-zA-Z]+\s+\S+|--[a-zA-Z0-9=-]+))*\s+[0-9.]+[smhd]?\s+/.test(cur)) {
      next = cur.replace(/^(?:\/usr\/bin\/)?timeout(?:\s+(?:-[a-zA-Z]+\s+\S+|--[a-zA-Z0-9=-]+))*\s+[0-9.]+[smhd]?\s+/, "").trimStart();
    }
    if (next === cur) break;
    cur = next;
  }
  return { cur, dangerousEnv: false, nestedSubshell: null };
}

function extractFirstShellWordRaw(s: string): string {
  const words = splitShellWords(s);
  return words[0] ?? "";
}

function extractFindExecCommands(seg: string): string[] {
  const toks: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let esc = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (esc) { cur += ch; esc = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; cur += ch; continue; }
    if (quote === '"') { if (ch === '"') quote = null; cur += ch; continue; }
    if (ch === "\\") { esc = true; cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (/\s/.test(ch)) { if (cur) { toks.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) toks.push(cur);
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t === "-exec" || t === "-execdir" || t === "-ok" || t === "-okdir") {
      const body: string[] = [];
      for (let j = i + 1; j < toks.length; j++) {
        const w = toks[j]!;
        if (w === ";" || w === "\\;" || w === "+") { i = j; break; }
        body.push(w);
        i = j;
      }
      if (body.length > 0) out.push(body.join(" "));
    }
  }
  return out;
}

/** Splits a shell invocation into top-level segments and nested substitutions and checks whether any executes a verification tool. */
export function isVerificationShellCommand(rawCmd: string, allowGstackBunHelper = false, depth = 0): boolean {
  if (depth > 8) return true;
  const trimmed = rawCmd.trim();
  if (!trimmed) return false;
  const { segments, substitutions } = extractShellSegmentsAndSubstitutions(trimmed);
  for (const sub of substitutions) {
    if (isVerificationShellCommand(sub, allowGstackBunHelper, depth + 1)) return true;
  }
  for (const rawSeg of segments) {
    const stripped = stripLeadingEnvAndWrappers(rawSeg);
    if (stripped.dangerousEnv) return true;
    if (stripped.nestedSubshell !== null) {
      if (isVerificationShellCommand(stripped.nestedSubshell, allowGstackBunHelper, depth + 1)) return true;
      continue;
    }
    const unwrapped = stripped.cur;
    if (!unwrapped) continue;

    if (/^(?:\/usr\/bin\/)?xargs(?:\s|$)/.test(unwrapped)) {
      const xrest = unwrapped.replace(/^(?:\/usr\/bin\/)?xargs(?:\s+(?:--?[a-zA-Z0-9=-]+|-[nPLI]\s+\S+))*\s*/, "").trim();
      if (xrest && isVerificationShellCommand(xrest, allowGstackBunHelper, depth + 1)) return true;
      continue;
    }

    if (/^(?:\/usr\/bin\/)?find(?:\s|$)/.test(unwrapped) && /(?:^|\s)-(?:exec|execdir|ok|okdir)(?:\s|$)/.test(unwrapped)) {
      for (const execCmd of extractFindExecCommands(unwrapped)) {
        if (isVerificationShellCommand(execCmd, allowGstackBunHelper, depth + 1)) return true;
      }
      continue;
    }

    if (/^["']?(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|dash|zsh)["']?(?:\s|$)/.test(unwrapped)) {
      const shWords = splitShellWords(unwrapped);
      if (shWords.length === 2 && (shWords[1] === "--version" || shWords[1] === "-v")) continue;
      let idx = 1;
      let foundC = false;
      while (idx < shWords.length) {
        const w = shWords[idx]!;
        if (w === "--") { idx++; break; }
        if (w === "-o" || w === "+o") { idx += 2; continue; }
        if (/^--(?:login|noprofile|norc|posix|verbose|restricted)$/.test(w)) { idx++; continue; }
        if (w.startsWith("+")) { idx++; continue; }
        if (w.startsWith("-")) {
          if (w.includes("c")) { foundC = true; idx++; break; }
          idx++;
          continue;
        }
        break;
      }
      if (foundC) {
        if (idx < shWords.length && shWords[idx] === "--") idx++;
        if (idx < shWords.length) {
          if (isVerificationShellCommand(shWords[idx]!, allowGstackBunHelper, depth + 1)) return true;
          continue;
        }
      }
      return true;
    }

    if (/^(?:source|\.)(?:\s|$)/.test(unwrapped)) return true;

    if (/^eval(?:\s|$)/.test(unwrapped)) {
      const evalRest = unwrapped.replace(/^eval(?:\s+--)?\s*/, "").trim();
      const evalJoined = splitShellWords(evalRest).join(" ");
      if (evalRest && isVerificationShellCommand(evalRest, allowGstackBunHelper, depth + 1)) return true;
      if (evalJoined && evalJoined !== evalRest && isVerificationShellCommand(evalJoined, allowGstackBunHelper, depth + 1)) return true;
      continue;
    }

    const seg = unwrapped
      .replace(/^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*)(?:["']([^\s"']+)["'])/, "$1$2")
      .replace(/(\s)["']([A-Za-z0-9._/@:+-]+)["'](?=\s|$)/g, "$1$2");
    if (allowGstackBunHelper && isAllowedGstackBunSegment(seg)) continue;
    if (/^(?:\/usr\/bin\/|\/bin\/)?sed(?:\s|$)/.test(seg)) {
      if (!isSafeReadonlySedSegment(unwrapped)) return true;
      continue;
    }
    if (SEGMENT_READONLY_SEARCH_RE.test(seg)) continue;
    if (SEGMENT_VERIFICATION_RE.test(seg)) return true;
  }
  return false;
}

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

  const POLICY_BLOCKED_RE = /E_TOOL_POLICY|not available in this session|is not allowed|permission denied|PreToolUse:.*hook|blocked by (?:hook|policy)/i;
  const HARNESS_OR_NOT_FOUND_RE =
    /(?:E_TOOL_POLICY|not available in this session|is not allowed|permission to use .* denied|PreToolUse:.*hook|blocked by (?:hook|policy)|command not found|:\s*not found\b|cannot execute binary file|cannot execute:\s*permission denied)/i;
  const extractExitCodeFromToolResult = (txt: string): number | null => {
    const m = /(?:^|\n)\s*(?:Exit code|Command exited with (?:non-zero )?(?:status )?code|Process exited with code)[:\s]+(\d+)\b/i.exec(txt);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isSafeInteger(n) ? n : null;
  };
  const formatArgvCommand = (argv: readonly string[]): string => {
    if (
      argv.length >= 3 &&
      /^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|dash|zsh)$/.test(argv[0]!) &&
      /^-[a-zA-Z]*c$/.test(argv[1]!)
    ) {
      return argv[2]!;
    }
    return argv.map((a) => (/[\s"'\\]/.test(a) ? JSON.stringify(a) : a)).join(" ");
  };
  const extractCommandFromRolloutArgs = (rawArgs: string): string => {
    const trimmed = rawArgs.trim();
    if (!trimmed) return "";
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        return formatArgvCommand(parsed as string[]);
      }
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        for (const key of ["cmd", "command", "script", "argv"]) {
          const val = obj[key];
          if (typeof val === "string" && val.trim()) return val;
          if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
            return formatArgvCommand(val as string[]);
          }
        }
      }
    } catch {
      // non-JSON plain command fallback
    }
    return trimmed;
  };

  const allowSubagents = CANONICAL_TOOL_POLICIES[MATRIX_ARM_SPECS[armId].tool_policy_id].allow_subagents;
  const isSubagentToolName = (name: string): boolean => /^(?:spawn_agent|Agent|Task)$/i.test(name);

  // Index full untruncated tool calls AND outputs/exit codes from transcript.ndjson (calls.json truncates at 2,000 chars and omits outputs).
  const transcriptPath = join(sessionDir, "transcript.ndjson");
  const outputById = new Map<string, { text: string; exitCode: number | null; isError: boolean }>();
  const claudeToolUseById = new Map<string, { id: string; name: string; cmd: string; inputStr: string }>();
  const claudeToolUseList: Array<{ id: string; name: string; cmd: string; inputStr: string }> = [];
  let claudeTranscriptCorrupt = 0;
  if (existsSync(transcriptPath)) {
    let turnIdx = 1;
    for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === "thread.started" && outputById.size > 0) turnIdx++;
        if (msg.type === "item.completed" && msg.item && typeof msg.item === "object") {
          const it = msg.item as Record<string, unknown>;
          const rawId = typeof it.id === "string" ? it.id : "";
          const outStr = typeof it.aggregated_output === "string" ? it.aggregated_output : "";
          const ec = typeof it.exit_code === "number" ? it.exit_code : null;
          if (rawId) {
            const rec = { text: outStr, exitCode: ec, isError: ec !== null && ec !== 0 };
            outputById.set(rawId, rec);
            outputById.set(String(turnIdx) + ":" + rawId, rec);
          }
        }
        const content = (msg.message as { content?: unknown } | undefined)?.content;
        const toolUseRes =
          msg.tool_use_result && typeof msg.tool_use_result === "object"
            ? (msg.tool_use_result as Record<string, unknown>)
            : null;
        if (host === "claude" && msg.type === "assistant" && Array.isArray(content)) {
          for (const block of content as Array<Record<string, unknown>>) {
            if (block.type === "tool_use") {
              const id = typeof block.id === "string" ? block.id : "";
              const name = typeof block.name === "string" ? block.name : "unknown";
              const inp = block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : null;
              const inputStr = JSON.stringify(block.input ?? {});
              const cmd =
                typeof inp?.command === "string"
                  ? inp.command
                  : typeof inp?.file_path === "string"
                    ? inp.file_path
                    : typeof inp?.path === "string"
                      ? inp.path
                      : typeof inp?.skill === "string"
                        ? inp.skill
                        : inputStr;
              const entry = { id, name, cmd, inputStr };
              if (id) claudeToolUseById.set(id, entry);
              claudeToolUseList.push(entry);
            }
          }
        }
        if (msg.type === "user" && Array.isArray(content)) {
          for (const block of content as Array<Record<string, unknown>>) {
            if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
              const txt = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
              const explicitEc =
                typeof block.exit_code === "number"
                  ? block.exit_code
                  : typeof toolUseRes?.exitCode === "number"
                    ? toolUseRes.exitCode
                    : typeof toolUseRes?.exit_code === "number"
                      ? toolUseRes.exit_code
                      : extractExitCodeFromToolResult(txt);
              outputById.set(block.tool_use_id, {
                text: txt,
                exitCode: explicitEc,
                isError: block.is_error === true || (explicitEc !== null && explicitEc !== 0),
              });
            }
          }
        }
      } catch {
        claudeTranscriptCorrupt++;
      }
    }
    if (host === "claude" && claudeTranscriptCorrupt > 0) {
      for (let i = 0; i < claudeTranscriptCorrupt; i++) corrupt.push("transcript.ndjson: corrupt line");
    }
  }

  // On Codex, ALWAYS walk all codex-sessions/rollout-*.jsonl files (root + child threads, untruncated, incl. CommandExecution items).
  const codexRolloutEvents: Array<{
    callId: string;
    name: string;
    cmd: string;
    rawArgs: string;
    exitCode: number | null;
    outText: string;
  }> = [];
  if (host === "codex") {
    const walked = walkRolloutFilesSafe(sessionDir);
    for (const rej of walked.symlink_rejections) corrupt.push("rollout_symlink_rejected: " + rej);
    const rolloutOutputById = new Map<string, string>();
    const rawFnCalls: Array<{ callId: string; name: string; rawArgs: string; cmd: string }> = [];
    const cmdExecById = new Map<string, { callId: string; cmd: string; exitCode: number | null; outText: string }>();
    for (const rf of walked.files) {
      for (const line of readFileSync(rf, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          corrupt.push("rollout: corrupt line");
          continue;
        }
        const payload = rec.payload as Record<string, unknown> | undefined;
        if (rec.type === "response_item" && payload?.type === "function_call") {
          const name = typeof payload.name === "string" ? payload.name : "exec";
          const rawArgs = typeof payload.arguments === "string" ? payload.arguments : JSON.stringify(payload.arguments ?? "");
          const callId = typeof payload.call_id === "string" ? payload.call_id : "";
          rawFnCalls.push({ callId, name, rawArgs, cmd: extractCommandFromRolloutArgs(rawArgs) });
        } else if (rec.type === "response_item" && payload?.type === "function_call_output") {
          const callId = typeof payload.call_id === "string" ? payload.call_id : "";
          const outStr = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "");
          if (callId) rolloutOutputById.set(callId, outStr);
        } else if (rec.type === "event_msg" && payload?.type === "item_completed") {
          const it = payload.item as Record<string, unknown> | undefined;
          if (it && it.type === "CommandExecution") {
            const itemId = typeof it.id === "string" ? it.id : "";
            const rawCommand = it.command;
            const cmdStr =
              typeof rawCommand === "string"
                ? rawCommand
                : Array.isArray(rawCommand) && rawCommand.every((x) => typeof x === "string")
                  ? formatArgvCommand(rawCommand as string[])
                  : "";
            const ec = typeof it.exit_code === "number" ? it.exit_code : null;
            const outText = typeof it.aggregated_output === "string" ? it.aggregated_output : "";
            const key = itemId || ("cmdexec_" + String(cmdExecById.size));
            cmdExecById.set(key, { callId: key, cmd: cmdStr, exitCode: ec, outText });
          }
        }
      }
    }
    const seenRolloutIds = new Set<string>();
    for (const rc of rawFnCalls) {
      if (rc.callId) seenRolloutIds.add(rc.callId);
      const outStr = rc.callId ? rolloutOutputById.get(rc.callId) ?? "" : "";
      const cmdExec = rc.callId ? cmdExecById.get(rc.callId) : undefined;
      codexRolloutEvents.push({
        callId: rc.callId,
        name: rc.name,
        cmd: cmdExec?.cmd || rc.cmd,
        rawArgs: rc.rawArgs,
        exitCode: cmdExec?.exitCode ?? extractExitCodeFromToolResult(outStr),
        outText: cmdExec?.outText || outStr,
      });
    }
    for (const [id, ce] of cmdExecById.entries()) {
      if (seenRolloutIds.has(id)) continue;
      codexRolloutEvents.push({
        callId: ce.callId,
        name: "CommandExecution",
        cmd: ce.cmd,
        rawArgs: ce.cmd,
        exitCode: ce.exitCode,
        outText: ce.outText,
      });
    }
  }

  let callsJsonOpened: boolean | null = null;
  const callsPath = join(sessionDir, "calls.json");
  const seenCallsFromCallsJson = existsSync(callsPath);
  const useCodexRolloutAsPrimary = host === "codex" && codexRolloutEvents.length > 0;
  const auditedClaudeIds = new Set<string>();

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
      } else if (!useCodexRolloutAsPrimary) {
        for (const rawCall of callList) {
          if (!rawCall || typeof rawCall !== "object") {
            corrupt.push("calls.json: malformed entry");
            continue;
          }
          const c = rawCall as Record<string, unknown>;
          const toolName = typeof c.tool === "string" ? c.tool : typeof c.name === "string" ? c.name : "unknown";
          const callOk = c.ok === true;
          const callId = typeof c.id === "string" ? c.id : "";
          if (callId) auditedClaudeIds.add(callId);
          const inp = c.input && typeof c.input === "object" ? (c.input as Record<string, unknown>) : null;
          const truncatedCmd =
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
          // Prefer untruncated transcript.ndjson command on Claude when available (fixes calls.json 2,000-char truncation).
          const untruncated = host === "claude" && callId ? claudeToolUseById.get(callId) : undefined;
          const cmd = untruncated ? untruncated.cmd : truncatedCmd;
          const joinedOut = callId ? outputById.get(callId) : undefined;
          const outText =
            typeof c.output === "string"
              ? c.output
              : typeof c.error === "string"
                ? c.error
                : typeof c.stderr === "string"
                  ? c.stderr
                  : joinedOut?.text ?? "";
          const parsedOutEc = joinedOut?.exitCode ?? extractExitCodeFromToolResult(outText);
          const callFailed = !callOk || joinedOut?.isError === true || (parsedOutEc !== null && parsedOutEc !== 0);
          const policyBlocked = callFailed && (POLICY_BLOCKED_RE.test(outText) || parsedOutEc === 126);
          if (policyBlocked) {
            blockedToolCalls++;
            continue;
          }
          bumpTool(toolName);
          if (!allowSubagents && isSubagentToolName(toolName)) {
            policyViolationCalls++;
            continue;
          }
          if (callOk && toolName === "Skill" && /review/i.test(cmd)) {
            gstackFileReads++;
          } else if (callOk && GSTACK_PATH_RE.test(cmd) && (toolName === "Read" || /\b(?:cat|head|tail|sed|less)\b/.test(cmd))) {
            gstackFileReads++;
          }
          if (callOk && GSTACK_HELPER_RE.test(cmd)) gstackHelperInvocations++;
          if (toolName === "Read" || toolName === "Grep" || toolName === "Glob" || toolName === "Skill") {
            readonlyToolCalls++;
          } else if (isVerificationShellCommand(cmd, armId === "full-gstack")) {
            if (!callFailed) {
              verificationToolCalls++;
              if (isReadonlyPolicy) policyViolationCalls++;
            } else if (!isReadonlyPolicy) {
              verificationToolCalls++;
            } else if (parsedOutEc !== 126 && parsedOutEc !== 127 && !HARNESS_OR_NOT_FOUND_RE.test(outText)) {
              verificationToolCalls++;
              policyViolationCalls++;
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

  // Audit any Claude transcript.ndjson tool_use entries not already audited via calls.json (or all of them when calls.json is absent).
  if (host === "claude" && claudeToolUseList.length > 0) {
    for (const info of claudeToolUseList) {
      if (seenCallsFromCallsJson && info.id && auditedClaudeIds.has(info.id)) continue;
      const joinedOut = info.id ? outputById.get(info.id) : undefined;
      const isError = joinedOut?.isError === true;
      const resultStr = joinedOut?.text ?? "";
      const parsedEc = joinedOut?.exitCode ?? extractExitCodeFromToolResult(resultStr);
      const policyBlocked = isError && (POLICY_BLOCKED_RE.test(resultStr) || parsedEc === 126);
      if (policyBlocked) {
        blockedToolCalls++;
        continue;
      }
      bumpTool(info.name);
      if (!allowSubagents && isSubagentToolName(info.name)) {
        policyViolationCalls++;
        continue;
      }
      if (!isError && info.name === "Read" && GSTACK_PATH_RE.test(info.inputStr)) gstackFileReads++;
      if (!isError && info.name === "Bash" && GSTACK_HELPER_RE.test(info.inputStr)) gstackHelperInvocations++;
      if (info.name === "Read" || info.name === "Grep" || info.name === "Glob" || info.name === "Skill") {
        readonlyToolCalls++;
        if (!isError && info.name === "Skill" && /review/i.test(info.inputStr)) gstackFileReads++;
      } else if (info.name === "Bash") {
        if (isVerificationShellCommand(info.cmd, armId === "full-gstack")) {
          if (!isError) {
            verificationToolCalls++;
            if (isReadonlyPolicy) policyViolationCalls++;
          } else if (!isReadonlyPolicy) {
            verificationToolCalls++;
          } else if (parsedEc !== 126 && parsedEc !== 127 && !HARNESS_OR_NOT_FOUND_RE.test(resultStr)) {
            verificationToolCalls++;
            policyViolationCalls++;
          } else {
            blockedToolCalls++;
          }
        } else {
          readonlyToolCalls++;
        }
      } else {
        readonlyToolCalls++;
      }
    }
  }

  // Audit full untruncated Codex rollouts (root + child threads + CommandExecution items) whenever rollout files hold events.
  if (useCodexRolloutAsPrimary) {
    for (const rc of codexRolloutEvents) {
      const outEc = rc.exitCode;
      const callFailed = outEc !== null && outEc !== 0;
      const blockedOut = callFailed && (outEc === 126 || POLICY_BLOCKED_RE.test(rc.outText));
      if (blockedOut) {
        blockedToolCalls++;
        continue;
      }
      bumpTool(rc.name);
      if (!allowSubagents && isSubagentToolName(rc.name)) {
        policyViolationCalls++;
        continue;
      }
      if (GSTACK_PATH_RE.test(rc.cmd) || GSTACK_PATH_RE.test(rc.rawArgs)) gstackFileReads++;
      if (GSTACK_HELPER_RE.test(rc.cmd) || GSTACK_HELPER_RE.test(rc.rawArgs)) gstackHelperInvocations++;
      if (isVerificationShellCommand(rc.cmd, armId === "full-gstack")) {
        if (!callFailed) {
          verificationToolCalls++;
          if (isReadonlyPolicy) policyViolationCalls++;
        } else if (!isReadonlyPolicy) {
          verificationToolCalls++;
        } else if (outEc !== 126 && outEc !== 127 && !HARNESS_OR_NOT_FOUND_RE.test(rc.outText)) {
          verificationToolCalls++;
          policyViolationCalls++;
        } else {
          blockedToolCalls++;
        }
      } else {
        readonlyToolCalls++;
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
  const hasNonNullAbs = obj.abstention_reason !== null && obj.abstention_reason !== undefined && obj.abstention_reason !== "";
  const unknownAbs = hasNonNullAbs && !(typeof obj.abstention_reason === "string" && VALID_ABSTENTION_SET.has(obj.abstention_reason));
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
  let sawTruncatedByCap = obj.truncated_by_cap === true || obj.findings_truncated === true;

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
    if (adjudicated.truncated_by_cap) sawTruncatedByCap = true;
    const rubIssues = validateAdjudicatedFinding(adjudicated);
    if (rubIssues.length === 0) {
      validBlockers.push({ item_id: itemId, file, line, rubric_valid: true });
    } else {
      invalidBlockers++;
    }
  }

  if (unknownAbs) {
    return {
      parsed: false,
      declared_verdict: "abstain",
      abstention_reason: "malformed",
      counterevidence_summary: counterSummary,
      blockers: [],
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied,
      parse_error: "Unrecognized abstention_reason: " + String(obj.abstention_reason),
      raw_json_slice: extracted.json,
    };
  }
  if (sawTruncatedByCap) {
    return {
      parsed: false,
      declared_verdict: "abstain",
      abstention_reason: "incomplete",
      counterevidence_summary: counterSummary,
      blockers: [],
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied ?? Math.max(1, rawList.length),
      parse_error: "Finding marked truncated_by_cap=true violates uncapped_severe_findings invariant",
      raw_json_slice: extracted.json,
    };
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

  const hasFindingsArray =
    Array.isArray(obj.findings) || Array.isArray(obj.blockers) || Array.isArray(obj.adjudicated_findings);
  if (verdictTok === null && !hasFindingsArray) {
    return {
      parsed: false,
      declared_verdict: "abstain",
      abstention_reason: "malformed",
      counterevidence_summary: counterSummary,
      blockers: [],
      invalid_blockers_count: invalidBlockers,
      raw_findings_count: rawList.length,
      reported_cap_applied: capApplied,
      parse_error: "Extracted JSON object is missing verdict and findings fields",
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
  let bareSevereAbstentions = 0;

  const missingCells: string[] = [];
  for (const slot of SUBJECT_MODEL_SLOTS) {
    for (const arm of MATRIX_ARMS) {
      const cellId = slot + "::" + arm;
      const cellRows = opts.sessions.filter((s) => s.trial.model_slot === slot && s.trial.arm_id === arm);
      if (cellRows.length < 2) {
        missingCells.push(cellId);
        if (cellRows.length === 0) continue;
      }
      let seriousTotal = 0;
      let seriousScoredTotal = 0;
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
        totalCost += s.telemetry.spent_usd + s.telemetry.unknown_micros / 1_000_000;
        totalLatency += s.telemetry.latency_seconds;
        verifyCalls += s.telemetry.verification_tool_calls;
        readonlyCalls += s.telemetry.readonly_tool_calls;
        if (s.telemetry.skill_activated) skillAct++;
        const isAbstain = s.trial.declared_verdict === "abstain";
        if (isAbstain) {
          abstentions++;
        }
        if (!unit) continue;
        const severeDefects = unit.defects.filter((d) => d.severity === "severe");
        seriousTotal += severeDefects.length;
        if (isAbstain) {
          if (arm === "bare" && severeDefects.length > 0) bareSevereAbstentions++;
        } else {
          seriousScoredTotal += severeDefects.length;
        }
        const validBlockers = isAbstain ? [] : s.trial.blockers.filter((b) => b.rubric_valid);
        if (unit.stratum === "clean_pr") {
          if (!isAbstain) {
            cleanCount++;
            if (validBlockers.length > 0 || s.trial.declared_verdict === "block") {
              cleanFalseBlocked++;
            }
            falseBlockers += validBlockers.length;
          }
        } else if (!isAbstain) {
          // Match severe defects independently (matching selector.ts scoreMatrixCell) so moderate defects cannot steal matches.
          const severeMatch = matchFindingsToDefects(validBlockers, severeDefects);
          const allMatch = matchFindingsToDefects(validBlockers, unit.defects);
          seriousCaught += severeMatch.bipartite_defect_indices.size;
          falseBlockers += validBlockers.length - allMatch.matched_finding_indices.size;
        }
      }

      if (totalCost <= 0) zeroSpendCells.push(cellId);
      if (abstentions === cellRows.length) allAbstainedCells.push(cellId);

      if (arm === "bare") {
        bareByModel[slot] = {
          caught: seriousCaught,
          total: seriousScoredTotal,
          recall: seriousScoredTotal > 0 ? round6(seriousCaught / seriousScoredTotal) : null,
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
  if (!opts.reconciliation.ledger_verified) {
    g1Reasons.push("Ledger reconciliation missing or unverified");
  }
  if (opts.reconciliation.reconciliation_diff_usd !== 0) {
    g1Reasons.push("Reconciliation diff non-zero: " + opts.reconciliation.reconciliation_diff_usd);
  }
  const unknownMicros = Math.max(
    opts.reconciliation.total_unknown_micros,
    opts.reconciliation.ledger_unknown_micros,
    opts.exposure.unknown_micros,
  );
  if (unknownMicros > 0) {
    g1Reasons.push("Unsettled unknown reservation micros present: " + unknownMicros);
  }
  const activeReservedMicros = Math.max(
    opts.exposure.active_reserved_micros,
    opts.reconciliation.total_active_reserved_micros,
    opts.reconciliation.ledger_active_reserved_micros,
  );
  if (activeReservedMicros > 0) {
    g1Reasons.push("Unsettled active reserved micros present: " + activeReservedMicros);
  }
  if (missingCells.length > 0) {
    g1Reasons.push("Incomplete Stage-0 schedule; missing cells (" + missingCells.length + "): " + missingCells.join(", "));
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

  // G3: bare ceiling (<75% pooled severe recall, failing closed if bare abstained on severe-defect units)
  const bareCaught = Object.values(bareByModel).reduce((a, b) => a + b.caught, 0);
  const bareTotal = Object.values(bareByModel).reduce((a, b) => a + b.total, 0);
  const bareRecall = bareTotal > 0 ? round6(bareCaught / bareTotal) : null;
  const g3Reasons: string[] = [];
  if (bareSevereAbstentions > 0) {
    g3Reasons.push("bare abstained on severe-defect unit(s): " + bareSevereAbstentions);
  }
  if (bareRecall === null) g3Reasons.push("bare had 0 scored severe defects in cohort");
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
  if (!neonAllZdr) g4Reasons.push("Neon OpenRouter ZDR not verified across active meters (checked=" + neonMeters.length + ")");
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
  const verboseRes = spawnSync("tar", ["--force-local", "-tvzf", opts.tarballPath], { encoding: "utf8", timeout: 30_000 });
  if (verboseRes.status !== 0) {
    throw new Error("E_INTERNAL: tar listing failed: " + (verboseRes.stderr ?? "").trim());
  }
  for (const rawLine of String(verboseRes.stdout ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const modeChar = trimmed[0];
    if (modeChar !== "-" && modeChar !== "d") {
      throw new Error("E_SANDBOX_VIOLATION: unsafe tar entry type (" + String(modeChar) + ") in archive");
    }
  }
  const pathsRes = spawnSync("tar", ["--force-local", "-tzf", opts.tarballPath], { encoding: "utf8", timeout: 30_000 });
  if (pathsRes.status !== 0) {
    throw new Error("E_INTERNAL: tar path listing failed: " + (pathsRes.stderr ?? "").trim());
  }
  const rawEntries = String(pathsRes.stdout ?? "").replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < rawEntries.length; idx++) {
    const entryPath = rawEntries[idx]!;
    if (idx === rawEntries.length - 1 && entryPath === "") continue;
    if (!entryPath) continue;
    const normalized = posix.normalize(entryPath);
    if (
      entryPath.includes("\0") ||
      entryPath.startsWith("/") ||
      entryPath.startsWith("\\") ||
      entryPath.split("/").includes("..") ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      normalized.startsWith("/")
    ) {
      throw new Error("E_SANDBOX_VIOLATION: unsafe tar path in archive: " + entryPath);
    }
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "cm3x5-tar-"));
  try {
    const res = spawnSync("tar", ["--force-local", "-xzf", opts.tarballPath, "-C", tmpDir], { encoding: "utf8", timeout: 30_000 });
    if (res.status !== 0) throw new Error("E_INTERNAL: tar extract failed: " + (res.stderr ?? "").trim());
    const findByName = (name: string): string | null => {
      const walk = (d: string): string | null => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          const st = lstatSync(p, { throwIfNoEntry: false });
          if (!st || st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            const hit = walk(p);
            if (hit) return hit;
          } else if (st.isFile() && e.name === name) return p;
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
  if (bundle.units.length !== bundle.manifest.units.length) {
    throw new Error("E_COHORT_SCHEMA: bundle.units length disagrees with bundle.manifest.units");
  }
  const manifestById = new Map(bundle.manifest.units.map((u) => [u.unit_id, u]));
  for (const u of bundle.units) {
    const mu = manifestById.get(u.unit_id);
    if (!mu || mu.stratum !== u.stratum || mu.diff_digest_sha256 !== u.diff_digest_sha256) {
      throw new Error("E_COHORT_SCHEMA: bundle.units entry diverges from validated manifest for " + u.unit_id);
    }
  }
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

/** Pure fail-closed preflight readiness evaluator (rejects unknown/active reservations, corrupt journal, unverified ledger, or ZDR/model mismatches). */
export function evaluatePreflightReadiness(opts: {
  probes: PreflightProbeOutcome[];
  reconciliation: ProxyReconciliationReport;
}): { status: "READY" | "FAILED"; all_neon_zdr: boolean; errors: string[] } {
  const { probes, reconciliation: rec } = opts;
  const errors: string[] = [];
  for (const p of probes) {
    const rids = rec.events.filter((e) => e.meter_id === p.meter_id).map((e) => e.event_id);
    p.reservation_ids = rids;
    const jm = rec.by_meter[p.meter_id];
    if (!p.response_model && jm && jm.response_models.length > 0) {
      p.response_model = jm.response_models[0]!;
    }
    const matched =
      p.response_model !== null &&
      (responseModelMatchesRequested(p.provider, p.requested_model, p.response_model) ||
        isBenignOpenRouterDateSuffixNormalization(p.provider, p.requested_model, p.response_model));
    const meterProblems = checkMeterSettlementProblems({
      unknown_micros: Math.max(p.unknown_micros, jm?.unknown_micros ?? 0),
      active_reserved_micros: jm?.active_reserved_micros ?? 0,
    });
    p.ok =
      p.status !== null &&
      p.status >= 200 &&
      p.status < 300 &&
      matched &&
      p.error === null &&
      meterProblems.length === 0;
    if (!p.ok) {
      errors.push(
        p.slot +
          " preflight failed: " +
          (p.error ?? (meterProblems.length > 0 ? meterProblems.join(",") : "response_model=" + String(p.response_model))),
      );
    }
  }
  if (rec.gemini_key_calls > 0) errors.push("GEMINI_API_KEY calls detected during preflight");
  if (rec.corrupt_journal_lines > 0) errors.push("preflight corrupt journal lines=" + rec.corrupt_journal_lines);
  if (!rec.ledger_verified) errors.push("preflight ledger verification missing");
  if (rec.reconciliation_diff_usd !== 0) errors.push("preflight reconciliation diff non-zero: " + rec.reconciliation_diff_usd);
  const unkMicros = Math.max(
    probes.reduce((a, p) => a + p.unknown_micros, 0),
    rec.total_unknown_micros,
    rec.ledger_unknown_micros,
  );
  if (unkMicros > 0) errors.push("preflight unsettled unknown micros=" + unkMicros);
  const activeMicros = Math.max(rec.total_active_reserved_micros, rec.ledger_active_reserved_micros);
  if (activeMicros > 0) errors.push("preflight unsettled active reserved micros=" + activeMicros);
  if (rec.model_mismatches > 0 || rec.missing_response_models > 0) {
    errors.push("preflight journal mismatches=" + rec.model_mismatches + " missing=" + rec.missing_response_models);
  }
  const neonMeters = Object.values(rec.by_meter).filter((m) => m.providers.includes("openrouter"));
  const allNeonZdr = neonMeters.length > 0 && neonMeters.every((m) => m.zdr_enforced_all_calls);
  if (!allNeonZdr) errors.push("Neon OpenRouter ZDR check failed");
  const ready = errors.length === 0 && probes.length === SUBJECT_MODEL_SLOTS.length && probes.every((p) => p.ok);
  return { status: ready ? "READY" : "FAILED", all_neon_zdr: allNeonZdr, errors };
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
  const validated = validatePreflightBudgetUsd(opts.budgetUsd ?? STAGE0_STRICT_HARD_CAP_USD);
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
  let stageLease: LeaseFile | null = null;
  let stageClosed = false;
  const probes: PreflightProbeOutcome[] = [];
  const errors: string[] = [];

  try {
    const budget = openOrLoadSharedBudget({ ledger, budgetLeaseId, budgetMicros: validated.budget_micros, runId });
    const committedSoFar = ledger.stages(budget.lease_id).reduce((acc, s) => acc + s.committed_micros, 0);
    const remainingMicros = Math.max(0, validated.budget_micros - committedSoFar);
    if (remainingMicros <= 0) {
      throw new Error("CAP_STOP: zero remaining shared budget before preflight");
    }
    stageLease = ledger.openStage(budget, {
      stage: "preflight_" + randomBytes(3).toString("hex"),
      run_id: runId,
      plan_micros: Math.min(4_000_000, remainingMicros),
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
        allowance_micros: Math.min(2_000_000, remainingMicros),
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
      const probeContainer = "cm3x5-pf-" + randomBytes(4).toString("hex");
      const run = spawnSync(
        docker,
        [
          "run", "--rm", "--name", probeContainer,
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
          "--network", net.name,
          "-e", "PROBE_URL", "-e", "PROBE_HEADERS", "-e", "PROBE_BODY",
          "--entrypoint", "/usr/local/bin/bun", opts.trialImage, "-e", probeScript,
        ],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? tmpdir(),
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
      if (run.signal === "SIGTERM" || run.error) {
        spawnSync(docker, ["rm", "-f", probeContainer], { encoding: "utf8", timeout: 10_000 });
      }
      probes.push({
        slot,
        provider,
        requested_model: modelSlug,
        response_model: respModel,
        status,
        ok: false,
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
      settle: ({ cap_stops }) => ledger.stageClose(stageLease!.lease_id, cap_stops[0]),
    });
    stageClosed = true;

    const rec = reconcileProxyJournalByMeter(journalPath, ledger);
    const readiness = evaluatePreflightReadiness({ probes, reconciliation: rec });
    errors.push(...readiness.errors);
    const allNeonZdr = readiness.all_neon_zdr;
    const totalSpent = probes.reduce((a, p) => a + p.spent_micros, 0);
    const totalUnk = Math.max(
      probes.reduce((a, p) => a + p.unknown_micros, 0),
      rec.total_unknown_micros,
      rec.ledger_unknown_micros,
    );
    const report: ThreeProviderPreflightReport = {
      schema_version: COMPILER_SCHEMA_VERSION,
      status: errors.length === 0 && readiness.status === "READY" ? "READY" : "FAILED",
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
    if (stageLease && !stageClosed) {
      try {
        if (proxy) {
          const jp = proxy.journal;
          const stopFn = proxy.stop;
          proxy = null;
          await recoverRun({
            stopProxy: stopFn,
            journal: jp,
            ledger,
            settle: ({ cap_stops }) => ledger.stageClose(stageLease!.lease_id, cap_stops[0]),
          });
        } else {
          ledger.stageClose(stageLease.lease_id);
        }
      } catch {
        try { proxy?.stop(); } catch {}
      }
    } else if (proxy) {
      try { proxy.stop(); } catch {}
    }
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

const PINNED_CODEX_VERSION_RE = new RegExp(
  "^(?:codex-cli\\s+)?" + PINNED_CODEX_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
);

/** Checks session audit telemetry against canonical ToolPolicySpec limits (fail-closed). */
export function checkToolPolicyLimits(
  audited: Pick<AuditedSessionArtifacts, "tool_calls_total" | "codex_version">,
  policySpec: { max_tool_calls: number },
  host: "claude" | "codex",
): string[] {
  const problems: string[] = [];
  if (audited.tool_calls_total > policySpec.max_tool_calls) {
    problems.push("tool_call_budget_exceeded:" + audited.tool_calls_total + ">" + policySpec.max_tool_calls);
  }
  if (host === "codex") {
    const rawVersion = typeof audited.codex_version === "string" ? audited.codex_version.trim() : "";
    if (!rawVersion) {
      problems.push("codex_version_missing");
    } else if (!PINNED_CODEX_VERSION_RE.test(rawVersion)) {
      problems.push("codex_version_mismatch:" + audited.codex_version);
    }
  }
  return problems;
}

/** Checks per-meter settlement completeness (fail-closed on unknown or active_reserved micros). */
export function checkMeterSettlementProblems(
  meterRec: Pick<MeterReconciliation, "unknown_micros" | "active_reserved_micros"> | null | undefined,
): string[] {
  const problems: string[] = [];
  if ((meterRec?.unknown_micros ?? 0) > 0) {
    problems.push("unknown_provider_cost:" + String(meterRec?.unknown_micros));
  }
  if ((meterRec?.active_reserved_micros ?? 0) > 0) {
    problems.push("active_reserved_provider_cost:" + String(meterRec?.active_reserved_micros));
  }
  return problems;
}

/** Filters Stage-0 schedule honoring both --only-sessions and --resume completed skips simultaneously. */
export function selectPendingStage0Sessions(
  schedule: readonly Stage0ScheduleItem[],
  opts: { onlySessions?: readonly string[]; completedSessionIds?: ReadonlySet<string> },
): Stage0ScheduleItem[] {
  const onlySet = opts.onlySessions && opts.onlySessions.length > 0 ? new Set(opts.onlySessions) : null;
  const completed = opts.completedSessionIds;
  return schedule.filter((s) => {
    if (onlySet && !onlySet.has(s.session_id)) return false;
    if (completed && completed.has(s.session_id)) return false;
    return true;
  });
}

/** Runs work items across up to concurrency workers, halting new dispatches immediately on first rejection or shouldStop(). */
export async function runConcurrentWithAbort<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<{ results: R[]; firstError: unknown | null }> {
  const results: R[] = [];
  let cursor = 0;
  let aborted = false;
  let firstError: unknown | null = null;
  let hasError = false;
  const workerCount = Math.max(0, Math.min(Math.max(1, concurrency), items.length));
  const worker = async () => {
    while (!aborted && !(shouldStop && shouldStop()) && cursor < items.length) {
      const item = items[cursor++]!;
      try {
        results.push(await fn(item));
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        aborted = true;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { results, firstError: hasError ? firstError : null };
}

/** Loads persisted sessions, collects ALL historical abstained meter_ids across retries, and detects mid-file JSON corruption. */
export function loadPersistedSessionsAudit(sessionsPath: string): {
  latestById: Map<string, PersistedSessionRecord>;
  allAbortedMeterIds: Set<string>;
  corruptNonTrailingLines: number;
} {
  const latestById = new Map<string, PersistedSessionRecord>();
  const allAbortedMeterIds = new Set<string>();
  let corruptNonTrailingLines = 0;
  if (!existsSync(sessionsPath)) return { latestById, allAbortedMeterIds, corruptNonTrailingLines };
  const rawLines = readFileSync(sessionsPath, "utf8").split("\n");
  let lastNonEmpty = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (rawLines[i]!.trim()) {
      lastNonEmpty = i;
      break;
    }
  }
  for (let i = 0; i <= lastNonEmpty; i++) {
    const line = rawLines[i]!;
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as PersistedSessionRecord;
      if (rec?.session_id && rec.trial && rec.telemetry) {
        latestById.set(rec.session_id, rec);
        if (rec.trial.declared_verdict === "abstain" && rec.telemetry.meter_id) {
          allAbortedMeterIds.add(rec.telemetry.meter_id);
        }
      } else if (i < lastNonEmpty) {
        corruptNonTrailingLines++;
      }
    } catch {
      if (i < lastNonEmpty) corruptNonTrailingLines++;
    }
  }
  return { latestById, allAbortedMeterIds, corruptNonTrailingLines };
}

/** Loads the latest persisted record per session_id (including abstentions) for authoritative reconciliation and gate evaluation. */
export function loadAllPersistedSessions(sessionsPath: string): Map<string, PersistedSessionRecord> {
  return loadPersistedSessionsAudit(sessionsPath).latestById;
}

/** Loads only non-abstained completed sessions so --resume skips finished sessions and retries prior abstentions. */
export function loadCompletedSessions(sessionsPath: string): Map<string, PersistedSessionRecord> {
  const out = new Map<string, PersistedSessionRecord>();
  for (const [id, rec] of loadAllPersistedSessions(sessionsPath).entries()) {
    if (rec.trial.declared_verdict !== "abstain") {
      out.set(id, rec);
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
  const requestedTimeoutMs = opts.timeoutMs;
  if (requestedTimeoutMs !== undefined && (!Number.isFinite(requestedTimeoutMs) || requestedTimeoutMs <= 0)) {
    throw new Error("E_USAGE: timeoutMs must be a positive finite number, got " + String(requestedTimeoutMs));
  }
  const requestedOpenrouterTimeoutMs = opts.openrouterTimeoutMs;
  if (requestedOpenrouterTimeoutMs !== undefined && (!Number.isFinite(requestedOpenrouterTimeoutMs) || requestedOpenrouterTimeoutMs <= 0)) {
    throw new Error("E_USAGE: openrouterTimeoutMs must be a positive finite number, got " + String(requestedOpenrouterTimeoutMs));
  }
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
  const resumed = opts.resume ? loadCompletedSessions(sessionsPath) : new Map<string, PersistedSessionRecord>();
  const pending = selectPendingStage0Sessions(schedule, {
    onlySessions: opts.onlySessions,
    completedSessionIds: opts.resume ? new Set(resumed.keys()) : undefined,
  });
  const runId = "stage0_" + randomBytes(4).toString("hex");
  const mgmtToken = "mgmt_" + randomBytes(24).toString("base64url");
  const proxyDir = join(absRunDir, "proxy-" + runId);
  mkdirSync(proxyDir, { recursive: true });
  const keys = providerKeysFromEnv(env);

  const ledger = LocalLedger.open(ledgerPath);
  let net: TrialNetwork | null = null;
  let proxy: ProxyHandle | null = null;
  let stageLease: LeaseFile | null = null;
  let stageClosed = false;
  const newSessions: PersistedSessionRecord[] = [];
  const priorAudit = opts.resume ? loadPersistedSessionsAudit(sessionsPath) : { latestById: new Map<string, PersistedSessionRecord>(), allAbortedMeterIds: new Set<string>(), corruptNonTrailingLines: 0 };
  if (priorAudit.corruptNonTrailingLines > 0) {
    throw new Error("E_INTERNAL: sessions.ndjson has " + priorAudit.corruptNonTrailingLines + " non-trailing corrupt line(s)");
  }
  const priorAll = priorAudit.latestById;
  const abortedMeters = new Set<string>(priorAudit.allAbortedMeterIds);

  try {
    const budget = openOrLoadSharedBudget({ ledger, budgetLeaseId, budgetMicros: validated.budget_micros, runId });
    stageLease = ledger.openStage(budget, { stage: "s0_" + randomBytes(3).toString("hex"), run_id: runId });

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

        const absReposRoot = resolve(opts.reposRoot);
        const srcRepo = resolve(absReposRoot, item.unit.repo_subdir);
        if (srcRepo !== absReposRoot && !srcRepo.startsWith(absReposRoot + "/")) {
          throw new Error("E_SANDBOX_VIOLATION: repo_subdir escapes reposRoot: " + item.unit.repo_subdir);
        }
        if (!existsSync(srcRepo)) throw new Error("E_COHORT_SCHEMA: missing prepared repo " + srcRepo);
        const preSafety = inspectDotGitSafety(srcRepo);
        if (!preSafety.ok) throw new Error("E_SANDBOX_VIOLATION: source repo .git unsafe: " + preSafety.problems.join("; "));
        const preAudit = auditSandboxRepo(srcRepo, { cutoffIso: item.unit.head_timestamp_utc });
        if (!preAudit.ok) throw new Error("E_SANDBOX_VIOLATION: source repo failed containment audit: " + preAudit.problems.join("; "));
        let workCopyCreated = false;
        let binding: Awaited<ReturnType<ProxyControl["bind"]>> | null = null;
        let bindingReleased = false;
        let session: AgentSession | null = null;
        let outcome: AgentOutcome | null = null;
        let termination = "infra_error";
        let oomKilled = false;
        let cellPrompt!: ReturnType<typeof buildCellConstantArmPrompt>;
        let workAudit!: ReturnType<typeof auditPostSessionWorktree>;
        let boundMeterId = "";

        try {
          cpSync(srcRepo, workCopy, { recursive: true, verbatimSymlinks: true });
          workCopyCreated = true;
          const preDigest = computeWorktreeFsDigest(workCopy);
          const preDotGitDigest = computeDotGitFsDigest(workCopy);
          const preHeadSha = runSafeHostGit(workCopy, ["rev-parse", "HEAD"]);
          if (preHeadSha !== item.unit.head_sha) {
            throw new Error("E_COHORT_SCHEMA: prepared repo HEAD " + preHeadSha + " != expected head_sha " + item.unit.head_sha);
          }
          runSafeHostGit(workCopy, ["cat-file", "-e", item.unit.base_sha + "^{commit}"]);

          cellPrompt = buildCellConstantArmPrompt({ armId: item.arm_id, host, frozenPrompts });
          const fullPrompt = renderUnitPrompt(cellPrompt.text, item.unit);
          writeFileSync(join(sessionDir, "prompt.txt"), fullPrompt, "utf8");

          binding = await ctrl.bind({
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
          boundMeterId = binding.meter_id;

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
              { host: toolBins.denyPythonScript, path: "/usr/bin/python3.11" },
              { host: toolBins.gitReadonlyContainerWrapper, path: "/usr/bin/git" },
              { host: toolBins.denyGitBlameScript, path: "/usr/lib/git-core/git-blame" },
            );
          } else if (item.arm_id === "full-gstack") {
            mounts.push(
              { host: toolBins.denyPythonScript, path: "/usr/bin/python3" },
              { host: toolBins.denyPythonScript, path: "/usr/bin/python3.11" },
              { host: toolBins.gitReadonlyContainerWrapper, path: "/usr/bin/git" },
              { host: toolBins.denyGitBlameScript, path: "/usr/lib/git-core/git-blame" },
            );
          }
          if (host === "claude" && item.arm_id === "full-gstack") {
            mounts.push({ host: toolBins.claudeGstackBashGuard, path: "/eval-tools/readonly-bash-guard.sh" });
          } else if (host === "claude" && item.arm_id !== "tools-minimal-instructions") {
            mounts.push({ host: toolBins.claudeReadonlyBashGuard, path: "/eval-tools/readonly-bash-guard.sh" });
          }

          const driver = host === "claude"
            ? claudeCodeDriver({
                model: modelSlug,
                provider: "anthropic",
                proxy: { baseUrl: proxy!.baseUrl, slot: binding.slot, token: binding.token },
                skill: item.arm_id === "full-gstack" ? { name: "review", home: CONTAINER_AGENT_HOME, namespaces: ["gstack"], roots: [CONTAINER_AGENT_HOME + "/.claude/skills/gstack/review", CONTAINER_AGENT_HOME + "/.claude/skills/review", ".claude/skills/gstack/review", ".claude/skills/review"], dir: CONTAINER_AGENT_HOME + "/.claude/skills/gstack/review" } : null,
                out: driverOut,
                maxTurns: policySpec.max_turns,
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

          const agentEnv = trialEnv("agent", {
            PATH: buildContainerPath(item.arm_id),
            HOME: CONTAINER_AGENT_HOME,
            LANG: "C.UTF-8",
            TERM: "dumb",
            ...(driver.env ?? {}),
          });
          const contractTask: ContractTask = { id: item.unit.unit_id, prompt: fullPrompt };

          try {
            session = sandbox.agent(item.unit.unit_id, { work: workCopy, env: agentEnv, network: net!.name, root: true, mounts });
            const policyWallMs = policySpec.max_wall_seconds * 1000;
            const desiredTimeoutMs =
              spec.route_policy.provider === "openrouter"
                ? (requestedOpenrouterTimeoutMs ?? requestedTimeoutMs ?? policyWallMs)
                : (requestedTimeoutMs ?? policyWallMs);
            const effectiveTimeoutMs = Math.min(desiredTimeoutMs, policyWallMs);
            outcome = await driver.run(session, contractTask, effectiveTimeoutMs);
            const termCode = "code" in outcome.termination && typeof outcome.termination.code === "string" ? outcome.termination.code : "";
            termination =
              termCode === "CAP_STOP"
                ? "cap_stop"
                : termCode === "E_ALLOWANCE" || termCode === "DR_ALLOWANCE_STOP"
                  ? "allowance_stop"
                  : outcome.termination.kind === "arm_failure"
                    ? outcome.termination.failure
                    : outcome.termination.kind;
            const termExit = "exitCode" in outcome.termination && typeof outcome.termination.exitCode === "number"
              ? outcome.termination.exitCode
              : null;
            oomKilled = (session.inspectOomKilled?.() ?? false) || termination === "oom" || termExit === 137;
          } catch (err) {
            writeFileSync(join(sessionDir, "driver-error.txt"), scrubSecrets(String(err)) + "\n", "utf8");
            termination = "infra_error";
          } finally {
            if (session) {
              const s = session;
              session = null;
              if (!oomKilled) {
                try { oomKilled = s.inspectOomKilled?.() ?? false; } catch {}
              }
              try { s.stop(); } catch {}
            }
            if (binding && !bindingReleased) {
              bindingReleased = true;
              try { await ctrl.unbind(binding.slot); } catch {}
              await ctrl.finalize(binding.meter_id).catch(() => null);
            }
          }

          workAudit = auditPostSessionWorktree(workCopy, preDigest, preHeadSha, preDotGitDigest);
        } finally {
          if (session) {
            const s = session;
            session = null;
            try { s.stop(); } catch {}
          }
          if (binding && !bindingReleased) {
            bindingReleased = true;
            try { await ctrl.unbind(binding.slot); } catch {}
            await ctrl.finalize(binding.meter_id).catch(() => null);
          }
          if (workCopyCreated) {
            try { removeTree(workCopy); } catch {}
          }
        }

        const rawModelText = (outcome?.turns ?? []).join("\n\n");
        writeFileSync(join(sessionDir, "raw-model-output.txt"), rawModelText, "utf8");
        const parsed = parseModelReviewSubmission(rawModelText);
        writeFileSync(join(sessionDir, "parsed-output.json"), JSON.stringify(parsed, null, 2) + "\n", "utf8");
        const audited = auditSessionDirectory(driverOut, item.arm_id, host, outcome?.opened ?? null);
        if (oomKilled) audited.corrupt_artifacts.push("container_oom_killed");
        for (const policyProblem of checkToolPolicyLimits(audited, policySpec, host)) {
          audited.corrupt_artifacts.push(policyProblem);
        }

        const meterRec = reconcileProxyJournalByMeter(proxy!.journal, null).by_meter[boundMeterId];
        for (const settleProb of checkMeterSettlementProblems(meterRec)) {
          audited.corrupt_artifacts.push(settleProb);
        }
        if ((meterRec?.cap_stops ?? 0) > 0 && termination !== "cap_stop" && termination !== "allowance_stop") {
          termination = "cap_stop";
        } else if ((meterRec?.allowance_stops ?? 0) > 0 && termination !== "cap_stop" && termination !== "allowance_stop") {
          termination = "allowance_stop";
        }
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
          abortedMeters.add(boundMeterId);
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
          meter_id: boundMeterId,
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

      let capStopObserved = false;
      const runWithCapTracking = async (item: Stage0ScheduleItem): Promise<PersistedSessionRecord> => {
        const rec = await runOne(item);
        if (rec.telemetry.cap_stopped) capStopObserved = true;
        return rec;
      };
      const openrouterPending = pending.filter((p) => SUBJECT_MODEL_SPECS[p.model_slot].route_policy.provider === "openrouter");
      const directPending = pending.filter((p) => SUBJECT_MODEL_SPECS[p.model_slot].route_policy.provider !== "openrouter");
      for (const item of openrouterPending) {
        if (capStopObserved) break;
        newSessions.push(await runWithCapTracking(item));
      }
      const { results: directResults, firstError } = await runConcurrentWithAbort(
        directPending,
        concurrency,
        (item) => runWithCapTracking(item),
        () => capStopObserved,
      );
      newSessions.push(...directResults);

      const stageJournal = proxy.journal;
      const stopStageProxy = proxy.stop;
      proxy = null;
      await recoverRun({
        stopProxy: stopStageProxy,
        journal: stageJournal,
        ledger,
        settle: ({ cap_stops }) => ledger.stageClose(stageLease!.lease_id, cap_stops[0]),
      });
      stageClosed = true;
      if (firstError !== null) {
        throw firstError;
      }
    } else {
      ledger.stageClose(stageLease.lease_id);
      stageClosed = true;
    }

    const mergedJournal = join(absRunDir, "merged-journal.ndjson");
    mergeJournals(collectJournalPaths(absRunDir), mergedJournal);
    const reconciliation = reconcileProxyJournalByMeter(mergedJournal, ledger, abortedMeters);
    const exposure = reconcileExactlyOnceExposure(reconciliation.events, validated.budget_micros);

    const mergedMap = new Map<string, PersistedSessionRecord>(priorAll);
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
    if (stageLease && !stageClosed) {
      try {
        if (proxy) {
          const jp = proxy.journal;
          const stopFn = proxy.stop;
          proxy = null;
          await recoverRun({
            stopProxy: stopFn,
            journal: jp,
            ledger,
            settle: ({ cap_stops }) => ledger.stageClose(stageLease!.lease_id, cap_stops[0]),
          });
        } else {
          ledger.stageClose(stageLease.lease_id);
        }
      } catch {
        try { proxy?.stop(); } catch {}
      }
    } else if (proxy) {
      try { proxy.stop(); } catch {}
    }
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

/** Streams an entire file of any size (including binary/NUL-containing files) with overlap to detect secret patterns. */
export function scanFileForSecrets(filePath: string): boolean {
  const CHUNK_SIZE = 1024 * 1024;
  const OVERLAP = 2048;
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const fd = openSync(filePath, "r");
  let tail = "";
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buf, 0, CHUNK_SIZE, null)) > 0) {
      const chunk = buf.subarray(0, bytesRead).toString("latin1");
      const windowText = tail + chunk;
      if (EXTRA_SECRET_RE.test(windowText) || SECRET_PATTERNS.some((re) => re.test(windowText))) {
        return true;
      }
      tail = windowText.length > OVERLAP ? windowText.slice(-OVERLAP) : windowText;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

/** Seals a custody bundle directory with deterministic SHA256SUMS after verifying zero secret leaks or symlinks. */
export function sealCustodyBundle(bundleDir: string): CustodySealResult {
  const absDir = resolve(bundleDir);
  const relFiles: string[] = [];
  const secretHits: string[] = [];
  const walk = (cur: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(cur, e.name);
      const st = lstatSync(full);
      const rel = relative(absDir, full).replace(/\\/g, "/");
      if (st.isSymbolicLink()) {
        throw new Error("E_SANDBOX_VIOLATION: symlink not allowed in custody bundle: " + rel);
      }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        if (rel === "SHA256SUMS") continue;
        relFiles.push(rel);
        if (scanFileForSecrets(full)) {
          secretHits.push(rel);
        }
      } else {
        throw new Error("E_SANDBOX_VIOLATION: non-regular entry in custody bundle: " + rel);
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

/** Verifies every entry in a sealed custody bundle SHA256SUMS manifest and rejects traversal, symlinks, or extra files. */
export function verifyCustodyBundle(bundleDir: string): { ok: boolean; checked: number; mismatches: string[] } {
  const absDir = resolve(bundleDir);
  const shaPath = join(absDir, "SHA256SUMS");
  if (!existsSync(shaPath) || lstatSync(shaPath).isSymbolicLink()) {
    return { ok: false, checked: 0, mismatches: ["SHA256SUMS missing or symlink"] };
  }
  const mismatches: string[] = [];
  const listed = new Set<string>();
  let checked = 0;
  for (const line of readFileSync(shaPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) { mismatches.push("malformed SHA256SUMS line: " + line); continue; }
    const relEntry = m[2]!;
    if (relEntry.startsWith("/") || relEntry.split("/").includes("..") || relEntry === "SHA256SUMS") {
      mismatches.push("unsafe manifest path: " + relEntry);
      continue;
    }
    const full = resolve(absDir, relEntry);
    if (!full.startsWith(absDir + "/")) {
      mismatches.push("path escapes bundle root: " + relEntry);
      continue;
    }
    const canonicalRel = relative(absDir, full).replace(/\\/g, "/");
    if (listed.has(canonicalRel)) {
      mismatches.push("duplicate SHA256SUMS entry: " + canonicalRel);
      continue;
    }
    listed.add(canonicalRel);
    if (!existsSync(full)) { mismatches.push("missing file: " + relEntry); continue; }
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      mismatches.push("symlink or non-regular file: " + relEntry);
      continue;
    }
    const actual = sha256File(full);
    if (actual !== m[1]!) mismatches.push("digest mismatch: " + relEntry);
    checked++;
  }
  const walkCheck = (cur: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(cur, e.name);
      const st = lstatSync(full);
      const rel = relative(absDir, full).replace(/\\/g, "/");
      if (st.isSymbolicLink()) {
        mismatches.push("unexpected symlink in bundle: " + rel);
        continue;
      }
      if (st.isDirectory()) walkCheck(full);
      else if (st.isFile()) {
        if (rel === "SHA256SUMS") continue;
        if (!listed.has(rel)) mismatches.push("unmanifested extra file: " + rel);
      } else {
        mismatches.push("unexpected non-regular entry: " + rel);
      }
    }
  };
  walkCheck(absDir);
  return { ok: mismatches.length === 0 && checked > 0, checked, mismatches };
}
