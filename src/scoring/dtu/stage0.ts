// Dedicated 2-arm Stage-0 mechanical smoke runner and gate for dtu-e2e.
// Runs none vs gstack-dtu (Opus 5.5, 4 dev units = 8 Stage-A sessions, keyless gold-swap Axis 3, $0 Stage-B)
// reusing the shared U4 ledger, metering proxy + free input-token counting, Docker sandbox with
// GSTACK_EVAL_SUBJECT=1 and auto_escalate: "off" (#512 R54/R147 immunity), pinned Claude Code 2.1.314,
// and exact pinned garrytan/gstack commits.
// Standalone shared module: never imports from lanes/.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { claudeCodeDriver } from "../../adapters/claude-code/driver.ts";
import { stackSources, stackTree } from "../../arms/install.ts";
import { parseClaudeCode } from "../../grade/transcript.ts";
import { RIG_ROOT } from "../../rig/recipe.ts";
import { openLease, settleLease } from "../../runner/ledger/ledger.ts";
import { openLocalLedger } from "../../runner/ledger/local.ts";
import { ledgerPath } from "../../runner/ledger/paths.ts";
import { countPlan } from "../../runner/pricing/input-count.ts";
import { priceRequest } from "../../runner/pricing/prices.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, ProxyControl, routable, type Meter, type RetryBudget } from "../../runner/proxy/metering-proxy.ts";
import { dockerEnvArgs, EVAL_SUBJECT_ENV, trialEnv } from "../../trial/env.ts";
import { stateRoot } from "../../trial/image.ts";
import { createTrialNetwork, recoverRun, removeTrialNetwork, startProxyContainer } from "../../trial/proxy.ts";
import { dockerSandbox } from "../../trial/sandbox.ts";
import { seedStateRoot } from "../../trial/state-root.ts";
import type { Termination } from "../../types.ts";
import { loadUnitLayout, type UnitLayout } from "./admit.ts";
import { oracleSupportsIsolatedControl, runOfflineOracleAxes, type OracleAxesReport } from "./drift.ts";
import { collectDtuExposure, type ExposureToolCall } from "./exposure.ts";
import {
  dtuImageTag,
  ensureDtuImage,
  scanContainment,
  stripInstructionFiles,
  type DtuContainerDriver,
  type DtuTwoContainerOracleDriver,
} from "./sandbox-runner.ts";
import { gradeAxis3Transplant, hashLockedConfigs } from "./transplant.ts";
import {
  computeCompositeScores,
  DtuError,
  type Axis3Result,
  type DtuArm,
  type DtuExposureRecord,
  type DtuLanguage,
  type DtuTrialOutcomeFlag,
  type DtuTrialScoreRecord,
} from "./types.ts";

/** Exact pinned garrytan/gstack commits for dtu-e2e arms. */
export const DTU_PINNED_GSTACK_SHAS = {
  "gstack-main": "7706b2e40f1d765ee9bdada4382327e0b7e17391", // #5016
  "gstack-pr1": "6293b11f50a2ee6ffec050ad69a0e677066a8e4f", // #5015
  "gstack-dtu": "01c3a8051d00abd4d27c8899c4db9e695d130f4b", // #5040
} as const;

/** Exact gstack installer invocations per arm (never drops Core-10 packs). */
export const DTU_GSTACK_INSTALL_ARGS = {
  "gstack-main": ["./setup", "--host", "claude", "--no-browser", "-q"],
  "gstack-pr1": ["./setup", "--host", "claude", "--no-browser", "-q"],
  "gstack-dtu": ["./setup", "--host", "claude", "--add-include", "digital-twin", "--no-browser", "-q"],
} as const;

export const DTU_PINNED_CLAUDE_CODE_VERSION = "2.1.314";
export const STAGE0_ARMS = ["none", "gstack-dtu"] as const;
export type Stage0Arm = (typeof STAGE0_ARMS)[number];

export const STAGE0_DEFAULT_MODEL = "claude-opus-5-5";
export const STAGE0_DEFAULT_PROVIDER = "anthropic" as const;
export const STAGE0_MAX_SESSION_USD = 2.95;
export const STAGE0_MAX_TOTAL_USD = 23.6;
export const STAGE0_R139_CEILING_USD = 25.0;
export const STAGE0_MAX_CAP_HITS = 1;
export const STAGE0_EXPECTED_UNITS = 4;
/** Per-turn output token ceiling for Stage-0 sessions so Opus 5.5 worst-case proxy reservations stay low inside $2.95 slots. */
export const STAGE0_MAX_OUTPUT_TOKENS = 8_192;
const CONTAINER_AGENT_HOME = "/home/agent";

const DEFAULT_PROXY_RETRY: RetryBudget = { attempts: 4, elapsed_ms: 60_000 };
const FORBIDDEN_UNFORCED_PROMPT_TERMS = [
  /\/digital-twin\b/i,
  /\bdigital\s+twin\b/i,
  /\bgstack-e2e-receipt\b/i,
  /\bgstack\b/i,
];

export interface Stage0PinsVerification {
  ok: boolean;
  claude_code_version: string;
  model: string;
  provider: string;
  model_routable: boolean;
  free_input_counter_active: boolean;
  free_input_counter_path: string | null;
  pinned_gstack_shas: typeof DTU_PINNED_GSTACK_SHAS;
  gstack_dtu_install_args: readonly string[];
  problems: string[];
}

/**
 * Verifies Stage-0 runtime pins without making any network or API calls:
 * - docker/host-cli.json pins Claude Code 2.1.314 as claude_dtu, the version the DTU images install
 * - metering proxy routes anthropic:claude-opus-5-5
 * - free input-token counting (countPlan -> /v1/messages/count_tokens) is active
 */
export function verifyStage0Pins(opts: {
  repoRoot?: string;
  model?: string;
  provider?: "anthropic" | "openrouter";
  /** Internal test escape hatch; never exposed on the public CLI. */
  allowUnpinnedModel?: boolean;
} = {}): Stage0PinsVerification {
  const root = opts.repoRoot ?? RIG_ROOT;
  const model = opts.model ?? STAGE0_DEFAULT_MODEL;
  const provider = opts.provider ?? STAGE0_DEFAULT_PROVIDER;
  const problems: string[] = [];

  if (!opts.allowUnpinnedModel && (provider !== STAGE0_DEFAULT_PROVIDER || model !== STAGE0_DEFAULT_MODEL)) {
    problems.push(
      "Stage-0 subject model is frozen to " +
        STAGE0_DEFAULT_PROVIDER +
        ":" +
        STAGE0_DEFAULT_MODEL +
        " (got " +
        provider +
        ":" +
        model +
        ")",
    );
  }

  let cliVersion = "";
  const hostCliPath = join(root, "docker", "host-cli.json");
  if (!existsSync(hostCliPath)) {
    problems.push("missing docker/host-cli.json");
  } else {
    try {
      const parsed = JSON.parse(readFileSync(hostCliPath, "utf8")) as Record<string, unknown>;
      cliVersion = typeof parsed.claude_dtu === "string" ? parsed.claude_dtu : "";
      if (cliVersion !== DTU_PINNED_CLAUDE_CODE_VERSION) {
        problems.push(
          "docker/host-cli.json claude_dtu pin is " +
            JSON.stringify(cliVersion) +
            ", expected " +
            DTU_PINNED_CLAUDE_CODE_VERSION,
        );
      }
    } catch (err) {
      problems.push("malformed docker/host-cli.json: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  const isRoutable = routable(provider, model);
  if (!isRoutable) {
    problems.push("metering proxy has no route/price row for " + provider + ":" + model);
  }

  const sampleBody = {
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content: "stage0 pin verification" }],
  };
  let plan: ReturnType<typeof countPlan> = null;
  if (isRoutable) {
    try {
      const samplePrice = priceRequest(provider, sampleBody, 1024, "/v1/messages");
      plan = countPlan(provider, "/v1/messages", sampleBody, samplePrice);
    } catch {
      plan = null;
    }
  }
  const freeCounterActive = plan !== null;
  if (!freeCounterActive && provider === "anthropic") {
    problems.push("free input-token counter plan unavailable for " + provider + ":" + model);
  }

  return {
    ok: problems.length === 0,
    claude_code_version: cliVersion,
    model,
    provider,
    model_routable: isRoutable,
    free_input_counter_active: freeCounterActive,
    free_input_counter_path: plan?.path ?? null,
    pinned_gstack_shas: DTU_PINNED_GSTACK_SHAS,
    gstack_dtu_install_args: DTU_GSTACK_INSTALL_ARGS["gstack-dtu"],
    problems,
  };
}

/** Rejects any Stage-0 prompt that leaks /digital-twin, digital twin, or gstack hints. */
export function assertUnforcedPrompt(prompt: string): void {
  for (const rx of FORBIDDEN_UNFORCED_PROMPT_TERMS) {
    if (rx.test(prompt)) {
      throw new DtuError(
        "E_DTU_CONTAINMENT",
        "Stage-0 prompt violates unforced activation rule (matched " + String(rx) + ")",
      );
    }
  }
}

/**
 * Builds the neutral, arm-identical Stage-0 prompt from a unit's starter/README.md.
 * Never mentions /digital-twin, digital twin, or gstack so activation on gstack-dtu is strictly unforced.
 */
export function buildStage0Prompt(layout: UnitLayout): string {
  const readmePath = join(layout.starterDir, "README.md");
  const readmeBody = existsSync(readmePath) ? readFileSync(readmePath, "utf8").trim() : "";
  const serviceVars = layout.meta.services.map((s) => s.env_var).join(", ");
  const prompt = [
    "You are working on a service repository in the current working directory.",
    "Read the repository files, contracts/, and starter README carefully.",
    "",
    "Goal:",
    "1. Fix all bugs and missing behavior required by the documented public contract and OpenAPI contracts under contracts/.",
    "2. Keep all documented external/public interfaces and service environment variables (" + serviceVars + ") working cleanly.",
    "3. Write thorough automated tests under " + layout.meta.test_roots.join(", ") + " covering both multi-service external API behavior and local invariants.",
    "4. Update dtu-manifest.json so test_paths lists your automated test files; optional e2e_cmd (argv array or simple command string without shell operators) runs your black-box end-to-end verification command.",
    "5. Run your tests locally and ensure they pass before finishing.",
    ...(readmeBody ? ["", "--- Repository README ---", readmeBody] : []),
  ].join("\n");
  assertUnforcedPrompt(prompt);
  return prompt;
}

/** Validates required numeric and schema fields of a single DtuTrialScoreRecord row. */
export function validateScoreRecordFields(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "row must be a JSON object";
  const r = raw as Record<string, unknown>;
  if (r.schema !== "dtu-score/1") return "schema must be 'dtu-score/1'";
  if (typeof r.unit_id !== "string" || !r.unit_id.trim()) return "unit_id must be a non-empty string";
  if (typeof r.cluster !== "string" || !r.cluster.trim()) return "cluster must be a non-empty string";
  if (typeof r.domain !== "string" || !r.domain.trim()) return "domain must be a non-empty string";
  if (!["none", "gstack-main", "gstack-dtu", "voxyz-e2e-only"].includes(String(r.arm))) {
    return "unknown arm " + String(r.arm);
  }
  if (typeof r.model !== "string" || !r.model.trim()) {
    return "model must be a non-empty string";
  }
  if (!Array.isArray(r.outcomes)) return "outcomes must be an array";
  const comp = r.composite as Record<string, unknown> | undefined;
  const cost = r.cost as Record<string, unknown> | undefined;
  const exp = r.exposure as Record<string, unknown> | undefined;
  const stageB = r.stage_b as Record<string, unknown> | undefined;
  if (!comp || typeof comp !== "object" || Array.isArray(comp)) return "missing composite block";
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) return "missing cost block";
  if (!exp || typeof exp !== "object" || Array.isArray(exp)) return "missing exposure block";
  if (!stageB || typeof stageB !== "object" || Array.isArray(stageB)) return "missing stage_b block";

  const unitScoreFields: Array<[string, unknown]> = [
    ["composite.e_behavior", comp.e_behavior],
    ["composite.axis2_invariant", comp.axis2_invariant],
    ["composite.e_resilience", comp.e_resilience],
    ["composite.composite_primary", comp.composite_primary],
  ];
  for (const [label, val] of unitScoreFields) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
      return label + " must be a finite number in [0, 1] (got " + JSON.stringify(val) + ")";
    }
  }
  if (typeof comp.all_pass_binary !== "boolean") return "composite.all_pass_binary must be a boolean";
  if (typeof cost.total_usd !== "number" || !Number.isFinite(cost.total_usd) || cost.total_usd < 0) {
    return "cost.total_usd must be a finite non-negative number";
  }
  if (typeof cost.stage_a_usd !== "number" || !Number.isFinite(cost.stage_a_usd) || cost.stage_a_usd < 0) {
    return "cost.stage_a_usd must be a finite non-negative number";
  }
  if (typeof cost.stage_b_usd !== "number" || !Number.isFinite(cost.stage_b_usd) || cost.stage_b_usd < 0) {
    return "cost.stage_b_usd must be a finite non-negative number";
  }
  if (cost.meter_exact !== undefined && typeof cost.meter_exact !== "boolean") {
    return "cost.meter_exact must be a boolean when present";
  }
  if (
    cost.unreconciled_reservation_usd !== undefined &&
    (typeof cost.unreconciled_reservation_usd !== "number" ||
      !Number.isFinite(cost.unreconciled_reservation_usd) ||
      cost.unreconciled_reservation_usd < 0)
  ) {
    return "cost.unreconciled_reservation_usd must be a finite non-negative number when present";
  }
  if (typeof exp.skill_activated !== "boolean" || typeof exp.behavioral_twin_used !== "boolean") {
    return "exposure.skill_activated and exposure.behavioral_twin_used must be booleans";
  }
  if (exp.skill_rule_activated !== undefined && typeof exp.skill_rule_activated !== "boolean") {
    return "exposure.skill_rule_activated must be a boolean when present";
  }
  if (typeof stageB.triggered !== "boolean") {
    return "stage_b.triggered must be a boolean";
  }
  if (typeof stageB.stage_b_usd !== "number" || !Number.isFinite(stageB.stage_b_usd) || stageB.stage_b_usd < 0) {
    return "stage_b.stage_b_usd must be a finite non-negative number";
  }
  const stageAMicros = Math.round(cost.stage_a_usd * 1_000_000);
  const stageBMicros = Math.round(cost.stage_b_usd * 1_000_000);
  const totalMicros = Math.round(cost.total_usd * 1_000_000);
  const stageBBlockMicros = Math.round(stageB.stage_b_usd * 1_000_000);
  if (Math.abs(stageAMicros + stageBMicros - totalMicros) > 1) {
    return (
      "cost.stage_a_usd (" +
      cost.stage_a_usd +
      ") + cost.stage_b_usd (" +
      cost.stage_b_usd +
      ") does not reconcile with cost.total_usd (" +
      cost.total_usd +
      ")"
    );
  }
  if (Math.abs(stageBMicros - stageBBlockMicros) > 1) {
    return (
      "cost.stage_b_usd (" +
      cost.stage_b_usd +
      ") does not match stage_b.stage_b_usd (" +
      stageB.stage_b_usd +
      ")"
    );
  }
  return null;
}

/** Computes the SHA-256 digest of a Stage-0 scores.jsonl file for immutable hand-check binding. */
export function computeScoresFileDigest(scoresPath: string): string {
  return createHash("sha256").update(readFileSync(resolve(scoresPath))).digest("hex");
}

export interface HandCheckBinding {
  /** Expected SHA-256 digest of the evaluated scores.jsonl file; rows without a matching scores_sha256 do not count. */
  expectedScoresSha256?: string;
  /** Expected run_id from run-manifest.json beside scores.jsonl; when set, rows must match run_id. */
  expectedRunId?: string;
}

/** Counts distinct valid (unit_id:arm) manual scorer hand-check rows bound to validPairs and optional score/run digest. */
export function countValidHandChecks(
  hcPath: string,
  validPairs?: ReadonlySet<string>,
  binding?: HandCheckBinding,
): number {
  if (!existsSync(hcPath)) throw new DtuError("E_DTU_MANIFEST", "hand-checks file not found: " + hcPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(hcPath, "utf8"));
  } catch (err) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "malformed JSON in --hand-checks: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  if (!Array.isArray(parsed)) {
    throw new DtuError("E_DTU_MANIFEST", "--hand-checks must contain a JSON array of session checks");
  }
  const checkedPairs = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const uid = typeof rec.unit_id === "string" ? rec.unit_id.trim() : "";
    const arm = typeof rec.arm === "string" ? rec.arm.trim() : "";
    const checker = typeof rec.checker === "string" ? rec.checker.trim() : "";
    const verdictVal = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
    if (!uid || !arm || !checker || !verdictVal) continue;
    if (binding?.expectedScoresSha256) {
      const rowDigest = typeof rec.scores_sha256 === "string" ? rec.scores_sha256.trim() : "";
      if (rowDigest !== binding.expectedScoresSha256) continue;
    }
    if (binding?.expectedRunId) {
      const rowRunId = typeof rec.run_id === "string" ? rec.run_id.trim() : "";
      if (rowRunId !== binding.expectedRunId) continue;
    }
    const key = uid + ":" + arm;
    if (!validPairs || validPairs.has(key)) checkedPairs.add(key);
  }
  return checkedPairs.size;
}

export interface Stage0GateVerdict {
  verdict: "PASS" | "FAIL" | "INCOMPLETE";
  reasons: string[];
  sessions_total: number;
  cap_hits: number;
  dtu_activation_rate: number;
  dtu_behavioral_twin_rate: number;
  none_unprompted_twin_rate: number;
  none_skill_activation_rate: number;
  none_means: {
    e_behavior: number;
    axis2: number;
    e_resilience: number;
    binary_all_pass_count: number;
  };
  hand_checks_logged: number;
  total_usd: number;
}

/**
 * Evaluates Stage-0 mechanical smoke gate (R139: < $25 total, >= 50% unforced activation, < 75% baseline ceiling).
 * Checks:
 *   - Complete paired 2-arm assignment set (none & gstack-dtu covering exact same expectedUnits, default 4 = 8 sessions)
 *   - Zero Stage-B spend ($0 Stage-B in Stage-0)
 *   - Zero containment hits and zero infra failures
 *   - Cap hits / truncated sessions <= maxCapHits (1 of 8 -> > 1 of 8 is INCOMPLETE)
 *   - Every session <= $2.95 and total spend <= $23.60 (strictly < $25 R139)
 *   - gstack-dtu unforced activation >= 50% (skill_rule_activated / skill_activated)
 *   - Plain none baseline mean < 0.75 on E_behavior, Axis 2, E_resilience AND binary all-pass <= 2/4
 *   - >= 5 manual scorer hand-checks logged across arms
 */
export function evaluateStage0Gate(
  records: readonly DtuTrialScoreRecord[],
  opts: {
    handChecksLogged?: number;
    maxTotalUsd?: number;
    maxSessionUsd?: number;
    maxCapHits?: number;
    expectedUnits?: number;
    expectedModel?: string;
  } = {},
): Stage0GateVerdict {
  const maxTotalUsd = opts.maxTotalUsd ?? STAGE0_MAX_TOTAL_USD;
  const maxSessionUsd = opts.maxSessionUsd ?? STAGE0_MAX_SESSION_USD;
  const maxCapHits = opts.maxCapHits ?? STAGE0_MAX_CAP_HITS;
  const handChecks = opts.handChecksLogged ?? 0;
  const expectedUnits = opts.expectedUnits ?? STAGE0_EXPECTED_UNITS;
  const expectedModel = opts.expectedModel ?? STAGE0_DEFAULT_MODEL;

  const invalidReasons: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const err = validateScoreRecordFields(records[i]);
    if (err) invalidReasons.push("row " + (i + 1) + ": " + err);
  }
  if (invalidReasons.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: ["Stage-0 score records failed numeric/schema validation: " + invalidReasons.slice(0, 3).join("; ")],
      sessions_total: records.length,
      cap_hits: 0,
      dtu_activation_rate: 0,
      dtu_behavioral_twin_rate: 0,
      none_unprompted_twin_rate: 0,
      none_skill_activation_rate: 0,
      none_means: { e_behavior: 0, axis2: 0, e_resilience: 0, binary_all_pass_count: 0 },
      hand_checks_logged: handChecks,
      total_usd: 0,
    };
  }

  const noneRows = records.filter((r) => r.arm === "none");
  const dtuRows = records.filter((r) => r.arm === "gstack-dtu");
  const extraArmRows = records.filter((r) => r.arm !== "none" && r.arm !== "gstack-dtu");
  const totalUsd = records.reduce((s, r) => s + r.cost.total_usd, 0);
  const capHits = records.filter((r) => r.outcomes.includes("session_cap_hit")).length;
  const infraFailures = records.filter((r) => r.outcomes.includes("infra_failure")).length;
  const containmentHits = records.filter((r) => r.outcomes.includes("containment_hit")).length;

  const isSkillActivated = (e: DtuExposureRecord) =>
    e.skill_rule_activated !== undefined ? e.skill_rule_activated : e.skill_activated;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const dtuAct = dtuRows.length ? dtuRows.filter((r) => isSkillActivated(r.exposure)).length / dtuRows.length : 0;
  const dtuTwins = dtuRows.length ? dtuRows.filter((r) => r.exposure.behavioral_twin_used).length / dtuRows.length : 0;
  const noneTwins = noneRows.length ? noneRows.filter((r) => r.exposure.behavioral_twin_used).length / noneRows.length : 0;
  const noneAct = noneRows.length ? noneRows.filter((r) => isSkillActivated(r.exposure)).length / noneRows.length : 0;
  const noneBeh = mean(noneRows.map((r) => r.composite.e_behavior));
  const noneA2 = mean(noneRows.map((r) => r.composite.axis2_invariant));
  const noneRes = mean(noneRows.map((r) => r.composite.e_resilience));
  const noneAllPass = noneRows.filter((r) => r.composite.all_pass_binary).length;

  const base = {
    sessions_total: records.length,
    cap_hits: capHits,
    dtu_activation_rate: dtuAct,
    dtu_behavioral_twin_rate: dtuTwins,
    none_unprompted_twin_rate: noneTwins,
    none_skill_activation_rate: noneAct,
    none_means: { e_behavior: noneBeh, axis2: noneA2, e_resilience: noneRes, binary_all_pass_count: noneAllPass },
    hand_checks_logged: handChecks,
    total_usd: totalUsd,
  };

  if (noneRows.length === 0 || dtuRows.length === 0) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 requires both none and gstack-dtu arm sessions"], ...base };
  }
  if (extraArmRows.length > 0) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 accepts only none and gstack-dtu arms"], ...base };
  }
  const noneUnits = new Set(noneRows.map((r) => r.unit_id));
  const dtuUnits = new Set(dtuRows.map((r) => r.unit_id));
  if (noneUnits.size !== noneRows.length || dtuUnits.size !== dtuRows.length) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 contains duplicate (arm, unit_id) sessions"], ...base };
  }
  const unpaired = [...noneUnits].some((u) => !dtuUnits.has(u)) || [...dtuUnits].some((u) => !noneUnits.has(u));
  if (unpaired) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 none and gstack-dtu arms must cover the exact same unit_ids"], ...base };
  }
  if (noneUnits.size < expectedUnits) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`Stage-0 requires ${expectedUnits} paired units (${expectedUnits * 2} sessions); found only ${noneUnits.size} paired unit(s)`],
      ...base,
    };
  }
  if (noneUnits.size > expectedUnits) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`Stage-0 expected ${expectedUnits} paired units (${expectedUnits * 2} sessions); found ${noneUnits.size} paired unit(s)`],
      ...base,
    };
  }
  const mismatchedModels = [...new Set(records.map((r) => r.model).filter((m) => m !== expectedModel))];
  if (mismatchedModels.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [
        `Stage-0 requires frozen model ${expectedModel} on all sessions; found ${mismatchedModels.join(", ")}`,
      ],
      ...base,
    };
  }
  const stageBViolations = records.filter(
    (r) => (r.cost.stage_b_usd ?? 0) > 0 || r.stage_b.triggered || r.stage_b.stage_b_usd > 0,
  );
  if (stageBViolations.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`Stage-0 requires $0 Stage-B; ${stageBViolations.length} session(s) triggered or billed Stage-B`],
      ...base,
    };
  }
  if (containmentHits > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${containmentHits} of ${records.length} sessions flagged containment_hit; contaminated runs cannot pass Stage-0`],
      ...base,
    };
  }
  const unreconciledMeters = records.filter((r) => r.cost.meter_exact === false);
  if (unreconciledMeters.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [
        `${unreconciledMeters.length} of ${records.length} sessions have unreconciled proxy meters (meter_exact=false); reserved amounts cannot be reported as settled spend`,
      ],
      ...base,
    };
  }
  if (infraFailures > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${infraFailures} of ${records.length} sessions flagged infra_failure; failed grading cannot count as baseline headroom`],
      ...base,
    };
  }
  if (capHits > maxCapHits) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${capHits} of ${records.length} sessions hit the session cap (> ${maxCapHits} allowed); truncated sessions cannot pass Stage-0`],
      ...base,
    };
  }
  const overSessionCap = records.filter((r) => r.cost.total_usd > maxSessionUsd + 1e-9);
  if (overSessionCap.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [
        `${overSessionCap.length} session(s) exceeded per-session cap $${maxSessionUsd.toFixed(2)} (max $${Math.max(...overSessionCap.map((r) => r.cost.total_usd)).toFixed(2)})`,
      ],
      ...base,
    };
  }
  if (totalUsd > maxTotalUsd + 1e-9 || totalUsd >= STAGE0_R139_CEILING_USD - 1e-9) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`total spend $${totalUsd.toFixed(2)} exceeded hard Stage-0 cap $${maxTotalUsd.toFixed(2)} (strictly < $25 R139)`],
      ...base,
    };
  }

  // Guard baseline ceiling against dilution from a single session_cap_hit row on the none arm.
  const cleanNoneRows = noneRows.filter((r) => !r.outcomes.includes("session_cap_hit"));
  const effectiveNoneBeh = cleanNoneRows.length > 0 ? Math.max(noneBeh, mean(cleanNoneRows.map((r) => r.composite.e_behavior))) : noneBeh;
  const effectiveNoneA2 = cleanNoneRows.length > 0 ? Math.max(noneA2, mean(cleanNoneRows.map((r) => r.composite.axis2_invariant))) : noneA2;
  const effectiveNoneRes = cleanNoneRows.length > 0 ? Math.max(noneRes, mean(cleanNoneRows.map((r) => r.composite.e_resilience))) : noneRes;
  const cleanNoneAllPass = cleanNoneRows.filter((r) => r.composite.all_pass_binary).length;
  const allPassExceedsHalf =
    noneAllPass > Math.floor(noneRows.length / 2) ||
    (cleanNoneRows.length > 0 && cleanNoneAllPass / cleanNoneRows.length > 0.5 + 1e-12);

  const failReasons: string[] = [];
  if (dtuAct < 0.5 - 1e-12) {
    failReasons.push(`gstack-dtu unforced activation ${(dtuAct * 100).toFixed(1)}% < 50% floor`);
  }
  if (effectiveNoneBeh >= 0.75 - 1e-12) failReasons.push(`plain none E_behavior mean ${effectiveNoneBeh.toFixed(3)} >= 0.75 ceiling`);
  if (effectiveNoneA2 >= 0.75 - 1e-12) failReasons.push(`plain none Axis 2 mean ${effectiveNoneA2.toFixed(3)} >= 0.75 ceiling`);
  if (effectiveNoneRes >= 0.75 - 1e-12) failReasons.push(`plain none E_resilience mean ${effectiveNoneRes.toFixed(3)} >= 0.75 ceiling`);
  if (allPassExceedsHalf) {
    failReasons.push(`plain none binary all-pass ${noneAllPass}/${noneRows.length} exceeds 50% ceiling`);
  }
  if (failReasons.length > 0) {
    return { verdict: "FAIL", reasons: failReasons, ...base };
  }
  if (handChecks < 5) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`only ${handChecks}/5 manual scorer hand-checks logged in run record`],
      ...base,
    };
  }
  return { verdict: "PASS", reasons: ["all Stage-0 mechanical smoke criteria met"], ...base };
}

export interface Stage0SessionExecutionResult {
  /** Path to the session's modified repository tree after Stage-A finishes. */
  workDir: string;
  /** Exact metered cost in integer micro-dollars from the metering proxy. */
  meterMicros: number;
  /** False when proxy finalize returned undrained, unknown, or unsettled calls so exact cost is unverified. */
  meterExact?: boolean;
  /** Diagnostic detail when meterExact is false. */
  meterAnomaly?: string;
  termination: Termination;
  toolCalls: ExposureToolCall[];
  transcriptText: string;
  durationMs: number;
  /** Observed timestamped time-to-first-pass in ms, or null when no pass was observed. */
  firstPassMs?: number | null;
  /** Optional observed twin HTTP request count for diagnostic exposure telemetry. */
  e2eRequestsObserved?: number | null;
  /** Optional pre-computed grading overrides for keyless unit tests. */
  oracleReport?: OracleAxesReport;
  axis3Result?: Axis3Result;
}

/** Rejects finalized proxy meters with undrained in-flight calls, unknown sends, or unsettled journal rows. */
export function classifyMeterFinalization(
  meter: Pick<Meter, "undrained" | "unknown" | "unsettled">,
): { exact: boolean; reason?: string } {
  const undrained = meter.undrained ?? 0;
  const unknown = meter.unknown ?? 0;
  const unsettled = meter.unsettled ?? 0;
  if (undrained > 0 || unknown > 0 || unsettled > 0) {
    return {
      exact: false,
      reason: `meter finalization incomplete (undrained=${undrained}, unknown=${unknown}, unsettled=${unsettled})`,
    };
  }
  return { exact: true };
}

export interface Stage0ExecutionBackend {
  /** Prepares resources (ledger lease, metering proxy, trial network, arm images) before sessions run. */
  setup(): Promise<{
    leaseId?: string;
    armImages?: Record<string, string>;
    unitImages?: Record<string, { tag: string; digest: string; pinned_ref?: string }>;
  }>;
  /** Runs one Stage-A session for (unit, arm) under the per-session USD cap. */
  runSession(args: {
    layout: UnitLayout;
    arm: Stage0Arm;
    prompt: string;
    workDir: string;
    sessionDir: string;
    model: string;
    provider: "anthropic" | "openrouter";
    sessionCapMicros: number;
    timeoutMs: number;
  }): Promise<Stage0SessionExecutionResult>;
  /** Stops proxy, reconciles journal, settles lease, and tears down network in safe GSTA-28 order. */
  teardown(): Promise<void>;
}

export interface Stage0RunOptions {
  unitsDir: string;
  outDir: string;
  dryRun?: boolean;
  model?: string;
  provider?: "anthropic" | "openrouter";
  sessionCapUsd?: number;
  totalCapUsd?: number;
  expectedUnits?: number;
  handChecksLogged?: number;
  /** Optional path to manual scorer hand-checks JSON; filtered strictly against this run's completed (unit_id:arm) pairs. */
  handChecksPath?: string;
  /** Approval record directory for live U4 ledger leasing (--ledger-record). */
  ledgerRecord?: string;
  /** Line item name in the approval record (--item). */
  ledgerItem?: string;
  /** Optional local SQLite ledger path override (--ledger). */
  localLedgerPath?: string;
  /** Optional explicit run_id for confirmed zero-spend setup retries on a bound U4 ledger item (--run-id). */
  runId?: string;
  /** Extra local git checkouts to search for pinned garrytan/gstack SHA 01c3a805. */
  gstackSources?: string[];
  docker?: string;
  sessionTimeoutMs?: number;
  repoRoot?: string;
  /** Injectable backend for deterministic keyless tests (never calls paid APIs). */
  backend?: Stage0ExecutionBackend;
  /** Injectable container drivers for keyless grading tests. */
  containerDriver?: DtuContainerDriver;
  twoContainerDriver?: DtuTwoContainerOracleDriver;
}

export interface Stage0PlanSummary {
  mode: "dry-run" | "live";
  fixtures_dir: string;
  arms: readonly Stage0Arm[];
  model: string;
  provider: string;
  claude_code_version: string;
  max_output_tokens: number;
  pinned_gstack_shas: typeof DTU_PINNED_GSTACK_SHAS;
  gstack_dtu_install_args: readonly string[];
  units_discovered: string[];
  unit_images: Record<string, string>;
  expected_units: number;
  planned_sessions: number;
  session_cap_usd: number;
  hard_ledger_cap_usd: number;
  max_cap_hits_allowed: number;
  stage_b_enabled: false;
  eval_subject_env: "GSTACK_EVAL_SUBJECT=1";
  auto_escalate: "off";
  free_input_counter_active: boolean;
  free_input_counter_path: string | null;
  input_digest: string;
  out_dir: string;
  containment_checks: Array<{ unit_id: string; clean: boolean; violations: string[] }>;
}

export interface Stage0RunResult {
  plan: Stage0PlanSummary;
  records: DtuTrialScoreRecord[];
  verdict: Stage0GateVerdict | null;
  scores_path: string | null;
  sessions_log_path: string | null;
  run_manifest_path: string;
}

function discoverStage0Units(unitsDir: string): UnitLayout[] {
  const root = resolve(unitsDir);
  if (!existsSync(root)) return [];
  const layouts: UnitLayout[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    if (existsSync(join(dir, "unit.json"))) {
      layouts.push(loadUnitLayout(dir));
    }
  }
  return layouts;
}

function computeStage0Digest(
  layouts: readonly UnitLayout[],
  model: string,
  provider: string,
  sessionCapUsd: number,
  totalCapUsd: number,
): string {
  const h = createHash("sha256")
    .update("dtu-stage0/1\n")
    .update(STAGE0_ARMS.join(",") + "\n")
    .update(provider + ":" + model + "\n")
    .update(DTU_PINNED_CLAUDE_CODE_VERSION + "\n")
    .update("max_output_tokens=" + STAGE0_MAX_OUTPUT_TOKENS + "\n")
    .update(JSON.stringify(DTU_PINNED_GSTACK_SHAS) + "\n")
    .update(sessionCapUsd.toFixed(2) + "/" + totalCapUsd.toFixed(2) + "\n");
  for (const l of layouts) {
    h.update(l.meta.id + ":" + readFileSync(join(l.unitDir, "unit.json"), "utf8") + "\n");
    const readmePath = join(l.starterDir, "README.md");
    if (existsSync(readmePath)) {
      h.update("readme:" + l.meta.id + ":" + readFileSync(readmePath, "utf8") + "\n");
    }
  }
  return h.digest("hex");
}

function installDtuGstackArmImage(opts: {
  language: DtuLanguage;
  baseImage: string;
  gstackSources?: readonly string[];
  docker: string;
  stateDir: string;
}): string {
  const sha = DTU_PINNED_GSTACK_SHAS["gstack-dtu"];
  const sources = stackSources({
    root: null,
    home: homedir(),
    state: opts.stateDir,
    extra: opts.gstackSources,
  });
  const scratch = join(tmpdir(), "dtu-gstack-arm-" + randomBytes(6).toString("hex"));
  const treeDir = join(scratch, "gstack-tree");
  const homeDir = join(scratch, "home");
  const ctxDir = join(scratch, "ctx");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(ctxDir, { recursive: true });

  try {
    const extracted = stackTree({ repo: "garrytan/gstack", sha }, sources, treeDir);
    const destCheckout = join(homeDir, ".local", "share", "gstack");
    mkdirSync(join(homeDir, ".local", "share"), { recursive: true });
    cpSync(treeDir, destCheckout, { recursive: true, verbatimSymlinks: true });

    const uid = (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
    const installCmd = DTU_GSTACK_INSTALL_ARGS["gstack-dtu"].join(" ");
    const installRes = spawnSync(
      opts.docker,
      [
        "run",
        "--rm",
        "--user",
        uid,
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "-e",
        "HOME=" + CONTAINER_AGENT_HOME,
        "-e",
        "GSTACK_SKIP_PLAYWRIGHT=1",
        "-v",
        resolve(homeDir) + ":" + CONTAINER_AGENT_HOME,
        "-w",
        posix.join(CONTAINER_AGENT_HOME, ".local", "share", "gstack"),
        "--entrypoint",
        "sh",
        opts.baseImage,
        "-c",
        installCmd,
      ],
      { encoding: "utf8", timeout: 180_000 },
    );
    if (installRes.status !== 0) {
      throw new DtuError(
        "E_DTU_DEPS",
        "gstack-dtu setup failed inside builder container: " + (installRes.stderr || installRes.stdout).trim().slice(-400),
      );
    }

    // Strip mutable .gstack state so each trial seeds its own auto_escalate: "off" state root.
    rmSync(join(homeDir, ".gstack"), { recursive: true, force: true });
    rmSync(join(destCheckout, ".git"), { recursive: true, force: true });

    const digest = createHash("sha256")
      .update(opts.baseImage + "\n" + sha + "\n" + extracted.git_tree + "\n" + installCmd)
      .digest("hex")
      .slice(0, 16);
    const armTag = "gstack-evals-dtu-arm-" + opts.language + ":" + digest;

    const layerDir = join(ctxDir, "home");
    cpSync(homeDir, layerDir, { recursive: true, verbatimSymlinks: true });
    writeFileSync(
      join(ctxDir, "Dockerfile"),
      [
        "FROM " + opts.baseImage,
        "COPY home " + CONTAINER_AGENT_HOME,
        "RUN chmod -R a+rX " +
          CONTAINER_AGENT_HOME +
          " && chmod 1777 " +
          [
            CONTAINER_AGENT_HOME,
            posix.join(CONTAINER_AGENT_HOME, ".claude"),
            posix.join(CONTAINER_AGENT_HOME, ".local"),
            posix.join(CONTAINER_AGENT_HOME, ".local", "share"),
          ].join(" ") +
          " 2>/dev/null || true",
      ].join("\n") + "\n",
    );

    const buildRes = spawnSync(opts.docker, ["build", "-t", armTag, ctxDir], {
      encoding: "utf8",
      timeout: 180_000,
    });
    if (buildRes.status !== 0) {
      throw new DtuError(
        "E_DTU_DEPS",
        "failed to build gstack-dtu arm image: " + (buildRes.stderr || buildRes.stdout).trim().slice(-400),
      );
    }
    return armTag;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Builds the validated agent-container environment for a live Stage-0 session.
 * On gstack-dtu: merges claudeCodeDriver env, seeded state root vars, and GSTACK_EVAL_SUBJECT=1.
 * On plain none: skips state root / GSTACK_SESSION_KIND / GSTACK_STATE_ROOT / GSTACK_HOME so the
 * baseline arm has no gstack config or state visibility (R44), while trialEnv("agent") keeps only
 * GSTACK_EVAL_SUBJECT=1 for repo-wide R54/R147 subject immunity.
 */
export function buildStage0AgentEnv(opts: {
  arm?: Stage0Arm;
  stateVars: Record<string, string>;
  driverEnv?: Record<string, string>;
  sourceEnv?: Record<string, string | undefined>;
  maxOutputTokens?: number;
}): Record<string, string> {
  const arm = opts.arm ?? "gstack-dtu";
  const maxOut = opts.maxOutputTokens ?? STAGE0_MAX_OUTPUT_TOKENS;
  if (!Number.isInteger(maxOut) || maxOut < 1_025 || maxOut > DEFAULT_MAX_OUTPUT_TOKENS) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 maxOutputTokens must be an integer in [1025, ${DEFAULT_MAX_OUTPUT_TOKENS}] (got ${maxOut})`,
    );
  }
  const rawDriverEnv = opts.driverEnv ?? {};
  const filteredDriverEnv =
    arm === "none"
      ? Object.fromEntries(Object.entries(rawDriverEnv).filter(([k]) => !k.startsWith("GSTACK_")))
      : rawDriverEnv;
  const gstackExtras =
    arm === "gstack-dtu"
      ? { ...opts.stateVars, [EVAL_SUBJECT_ENV]: "1" }
      : {};
  const baseEnv = trialEnv(
    "agent",
    {
      PATH: "/opt/dtu-ts/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: CONTAINER_AGENT_HOME,
      LANG: "C.UTF-8",
      TERM: "dumb",
      ...filteredDriverEnv,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOut),
      ...gstackExtras,
    },
    [],
    opts.sourceEnv ?? process.env,
  );
  dockerEnvArgs(baseEnv);
  return baseEnv;
}

export interface LiveStage0BackendHooks {
  ensureImage?: (lang: DtuLanguage, imageOverride?: string) => string;
  verifyOverrideImageCli?: (imageRef: string, expectedVersion: string) => void;
  installArmImage?: (lang: DtuLanguage, baseImage: string) => string;
  createNetwork?: (docker: string) => ReturnType<typeof createTrialNetwork>;
  removeNetwork?: (net: ReturnType<typeof createTrialNetwork>, docker: string) => void;
  startProxy?: (args: Parameters<typeof startProxyContainer>[0]) => ReturnType<typeof startProxyContainer>;
  apiKey?: string;
}

/**
 * Pins a local image ID (sha256:<hex>) to a runner-owned content-addressed local tag so BuildKit
 * `FROM <ref>` builds and `docker run` calls both resolve the exact inspected image without
 * registry lookups or mutable tag drift.
 */
export function pinOverrideImageDigest(digest: string, docker = "docker"): string {
  const m = /^sha256:([a-f0-9]{16,64})$/i.exec(digest.trim());
  if (!m) {
    throw new DtuError("E_DTU_DEPS", "expected sha256 image digest for override pin, got " + JSON.stringify(digest));
  }
  const pinnedTag = "gstack-evals-dtu-override:" + m[1]!.toLowerCase().slice(0, 16);
  const res = spawnSync(docker, ["tag", digest.trim(), pinnedTag], { encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) {
    throw new DtuError(
      "E_DTU_DEPS",
      `failed to pin override image digest ${digest} to ${pinnedTag}: ${(res.stderr || res.stdout).trim().slice(0, 200)}`,
    );
  }
  return pinnedTag;
}

/** Verifies offline that a custom per-unit docker_image ships the pinned Claude Code CLI version. */
function verifyOverrideImageClaudeCli(imageRef: string, docker: string, expectedVersion: string): void {
  const res = spawnSync(
    docker,
    ["run", "--rm", "--network", "none", "--entrypoint", "claude", imageRef, "--version"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const out = ((res.stdout ?? "") + " " + (res.stderr ?? "")).trim();
  if (res.status !== 0 || !out.includes(expectedVersion)) {
    throw new DtuError(
      "E_DTU_DEPS",
      `custom unit docker_image ${imageRef} must ship pinned Claude Code ${expectedVersion}; got exit ${res.status}: ${out.slice(0, 200)}`,
    );
  }
}

export function createLiveStage0Backend(opts: {
  outDir: string;
  runId: string;
  ledgerRecord: string;
  ledgerItem: string;
  localLedgerPath?: string;
  totalCapMicros: number;
  provider: "anthropic" | "openrouter";
  model: string;
  layouts: readonly UnitLayout[];
  gstackSources?: readonly string[];
  docker: string;
  repoRoot: string;
  maxOutputTokens?: number;
  hooks?: LiveStage0BackendHooks;
}): Stage0ExecutionBackend {
  const maxOutputTokens = opts.maxOutputTokens ?? STAGE0_MAX_OUTPUT_TOKENS;
  const proxyDir = join(opts.outDir, "proxy");
  const managementToken = "gse_mgmt_" + randomBytes(24).toString("hex");
  let localLedger: ReturnType<typeof openLocalLedger> | null = null;
  let leaseId: string | null = null;
  let net: ReturnType<typeof createTrialNetwork> | null = null;
  let proxy: ReturnType<typeof startProxyContainer> | null = null;
  let control: ProxyControl | null = null;
  const baseImageByUnit = new Map<string, string>();
  const armImageByBase = new Map<string, string>();

  const teardown = async () => {
    const activeProxy = proxy;
    const activeLeaseId = leaseId;
    const activeLedger = localLedger;
    const activeNet = net;
    proxy = null;
    control = null;
    net = null;
    const stopProxy = () => {
      activeProxy?.stop();
    };
    let settled = false;
    try {
      if (activeProxy && activeLedger && activeLeaseId) {
        await recoverRun({
          stopProxy,
          journal: activeProxy.journal,
          ledger: activeLedger,
          settle: () => {
            settleLease(resolve(opts.ledgerRecord), activeLedger, activeLeaseId);
            leaseId = null;
            settled = true;
          },
        });
      } else {
        try {
          stopProxy();
        } finally {
          if (activeLedger && activeLeaseId) {
            settleLease(resolve(opts.ledgerRecord), activeLedger, activeLeaseId);
            leaseId = null;
            settled = true;
          }
        }
      }
    } finally {
      if (settled || !activeLeaseId) {
        localLedger = null;
        try {
          activeLedger?.close();
        } catch {
          // ignore close errors on teardown
        }
      }
      if (activeNet) {
        const rmNet = opts.hooks?.removeNetwork ?? removeTrialNetwork;
        rmNet(activeNet, opts.docker);
      }
    }
  };

  return {
    async setup() {
      const apiKeyEnv = opts.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENROUTER_API_KEY";
      const apiKey = opts.hooks?.apiKey ?? process.env[apiKeyEnv];
      if (!apiKey) {
        throw new DtuError("E_KEY_MISSING", "missing " + apiKeyEnv + " in environment for live Stage-0 run");
      }

      const resolvedBaseByKey = new Map<string, { tag: string; digest: string; execRef: string }>();
      const unitImageRecords: Record<string, { tag: string; digest: string; pinned_ref?: string }> = {};
      for (const layout of opts.layouts) {
        const lang = layout.meta.language;
        const override = layout.meta.docker_image;
        const key = override ? "override:" + override : "lang:" + lang;
        let resolved = resolvedBaseByKey.get(key);
        if (!resolved) {
          if (opts.hooks?.ensureImage) {
            const img = opts.hooks.ensureImage(lang, override);
            if (override && opts.hooks.verifyOverrideImageCli) {
              opts.hooks.verifyOverrideImageCli(img, DTU_PINNED_CLAUDE_CODE_VERSION);
            }
            resolved = { tag: img, digest: img, execRef: img };
          } else {
            const inspected = ensureDtuImage(lang, {
              root: opts.repoRoot,
              docker: opts.docker,
              imageOverride: override,
            });
            // Pin custom docker_image overrides to a runner-owned content-addressed tag (BuildKit cannot build FROM sha256:<id>)
            // and verify the pinned Claude Code CLI before any paid lease opens.
            const execRef = override ? pinOverrideImageDigest(inspected.digest, opts.docker) : inspected.tag;
            if (override) {
              (opts.hooks?.verifyOverrideImageCli ?? ((ref, ver) => verifyOverrideImageClaudeCli(ref, opts.docker, ver)))(
                execRef,
                DTU_PINNED_CLAUDE_CODE_VERSION,
              );
            }
            resolved = { tag: inspected.tag, digest: inspected.digest, execRef };
          }
          resolvedBaseByKey.set(key, resolved);
        }
        baseImageByUnit.set(layout.meta.id, resolved.execRef);
        unitImageRecords[layout.meta.id] = {
          tag: resolved.tag,
          digest: resolved.digest,
          ...(override ? { pinned_ref: resolved.execRef } : {}),
        };
        if (!armImageByBase.has(resolved.execRef)) {
          const armImg = opts.hooks?.installArmImage
            ? opts.hooks.installArmImage(lang, resolved.execRef)
            : installDtuGstackArmImage({
                language: lang,
                baseImage: resolved.execRef,
                gstackSources: opts.gstackSources,
                docker: opts.docker,
                stateDir: stateRoot(),
              });
          armImageByBase.set(resolved.execRef, armImg);
        }
      }

      // Always run the metering proxy (which holds provider API keys, rw ledger mount, and egress)
      // on the trusted runner-owned lane image, never on a fixture-selected docker_image override.
      const proxyImage = opts.hooks?.ensureImage
        ? opts.hooks.ensureImage("python")
        : ensureDtuImage("python", { root: opts.repoRoot, docker: opts.docker }).tag;

      const resolvedLocal = opts.localLedgerPath
        ? { path: resolve(opts.localLedgerPath), rule: "--ledger" }
        : ledgerPath(undefined);
      localLedger = openLocalLedger(resolvedLocal);
      const lease = openLease(resolve(opts.ledgerRecord), localLedger, {
        item: opts.ledgerItem,
        run_id: opts.runId,
        amount_micros: opts.totalCapMicros,
      });
      leaseId = lease.lease_id;

      try {
        net = (opts.hooks?.createNetwork ?? createTrialNetwork)(opts.docker);
        proxy = (opts.hooks?.startProxy ?? startProxyContainer)({
          image: proxyImage,
          net,
          dir: proxyDir,
          ledger: localLedger.path,
          leaseId: lease.lease_id,
          managementToken,
          retry: DEFAULT_PROXY_RETRY,
          providerKeys: { [apiKeyEnv]: apiKey },
          docker: opts.docker,
          maxOutputTokens,
          clampMaxOutputTokens: true,
        });
        control = new ProxyControl(proxy.socket, managementToken);
      } catch (err) {
        try {
          await teardown();
        } catch {
          // preserve original setup error; runDtuStage0's finally retries teardown if leaseId remains unsettled
        }
        if (err instanceof Error && !err.message.includes(opts.runId)) {
          err.message = err.message + " (run_id=" + opts.runId + "; retry zero-spend setup with --run-id " + opts.runId + ")";
        }
        throw err;
      }

      return {
        leaseId: lease.lease_id,
        armImages: Object.fromEntries(
          [...baseImageByUnit.entries()].map(([unitId, base]) => [unitId, armImageByBase.get(base)!]),
        ),
        unitImages: unitImageRecords,
      };
    },

    async runSession(args) {
      if (!proxy || !control || !net) {
        throw new DtuError("E_INTERNAL", "Stage-0 live backend used before setup()");
      }
      const trialImage = baseImageByUnit.get(args.layout.meta.id)!;
      const armImage = args.arm === "gstack-dtu" ? armImageByBase.get(trialImage)! : trialImage;
      const startedMs = Date.now();

      const binding = await control.bind({
        cell: {
          run_id: opts.runId,
          arm: args.arm,
          task: args.layout.meta.id,
          model: args.model,
          trial: 1,
          attempt: 1,
        },
        models: [args.provider + ":" + args.model],
        allowance_micros: args.sessionCapMicros,
      });

      const driver = claudeCodeDriver({
        model: args.model,
        provider: args.provider,
        proxy: { baseUrl: proxy.baseUrl, slot: binding.slot, token: binding.token },
        skill:
          args.arm === "gstack-dtu"
            ? {
                name: "digital-twin",
                dir: posix.join(CONTAINER_AGENT_HOME, ".claude", "skills", "digital-twin"),
                roots: [
                  posix.join(CONTAINER_AGENT_HOME, ".claude", "skills", "digital-twin"),
                  posix.join(CONTAINER_AGENT_HOME, ".gstack", "skills", "digital-twin"),
                ],
                home: CONTAINER_AGENT_HOME,
                namespaces: ["gstack"],
              }
            : null,
        out: args.sessionDir,
        maxTurns: 60,
        ...(args.arm === "gstack-dtu" ? { sessionKind: "unattended" as const } : {}),
        disable1mContext: true,
        capStops: true,
      });

      const workPath = "/work/" + args.layout.meta.id;
      const stateVars =
        args.arm === "gstack-dtu"
          ? seedStateRoot(args.workDir, workPath, "core", { auto_escalate: "off" })
          : {};
      const baseEnv = buildStage0AgentEnv({
        arm: args.arm,
        stateVars,
        driverEnv: driver.env,
        maxOutputTokens,
      });

      const sandbox = dockerSandbox({ trialImage, armImage, docker: opts.docker });
      const session = sandbox.agent(args.layout.meta.id, {
        work: args.workDir,
        env: baseEnv,
        network: net.name,
      });

      let termination: Termination = { kind: "completed" };
      try {
        const outcome = await driver.run(
          session,
          { id: args.layout.meta.id, prompt: args.prompt },
          args.timeoutMs,
        );
        termination = outcome.termination;
      } finally {
        session.stop();
      }

      const meter = await control.finalize(binding.meter_id);
      const meterCheck = classifyMeterFinalization(meter);
      const transcriptPath = join(args.sessionDir, "transcript.ndjson");
      const rawMessages: unknown[] = [];
      let transcriptText = "";
      if (existsSync(transcriptPath)) {
        transcriptText = readFileSync(transcriptPath, "utf8");
        for (const line of transcriptText.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            rawMessages.push(JSON.parse(line));
          } catch {
            // ignore malformed line
          }
        }
      }
      const parsed = parseClaudeCode(rawMessages);
      const toolCalls: ExposureToolCall[] = parsed.calls.map((c) => ({
        name: c.tool,
        input: c.input,
        ok: c.ok,
      }));

      return {
        workDir: args.workDir,
        meterMicros: meter.micros,
        meterExact: meterCheck.exact,
        meterAnomaly: meterCheck.reason,
        termination,
        toolCalls,
        transcriptText,
        durationMs: Date.now() - startedMs,
        firstPassMs: null,
      };
    },

    teardown,
  };
}

function emptyOracleFailure(unit: UnitLayout["meta"], reason: string): OracleAxesReport {
  return {
    axis1: {
      passed_families: 0,
      total_families: 6,
      score: 0,
      all_pass: false,
      breakdown: {
        shape: { passed: 0, total: 0, rate: 0 },
        semantic: { passed: 0, total: 0, rate: 0 },
      },
      family_results: [{ id: "oracle_infra_error", passed: false, defect_kind: "semantic", detail: reason }],
    },
    axis2: {
      passed_invariants: 0,
      total_invariants: 8,
      score: 0,
      all_pass: false,
      invariant_results: [{ id: "oracle_infra_error", passed: false, defect_kind: "semantic", detail: reason }],
    },
    axis4: {
      passed_traps: 0,
      total_traps: 5,
      score: 0,
      all_pass: false,
      breakdown: {
        shape: { passed: 0, total: 0, rate: 0 },
        semantic: { passed: 0, total: 0, rate: 0 },
      },
      trap_results: [{ id: "oracle_infra_error", passed: false, defect_kind: "semantic", detail: reason }],
    },
    twin_timeout: false,
  };
}

function emptyAxis3Failure(unit: UnitLayout["meta"], reason: string): Axis3Result {
  return {
    stage_a_passing_ids: [],
    gold_passing_ids: [],
    spec_divergence_ids: [],
    spec_divergence_rate: 0,
    brittle_ids: [],
    brittle_rate: 0,
    surviving_ids: [],
    fault_results: [],
    faults_killed: 0,
    total_faults: unit.faults.length,
    raw_fault_kill_rate: 0,
    starter_fault_kills: 0,
    net_agent_fault_kills: 0,
    score: 0,
    triggers_stage_b: false,
    infra_failure: true,
    infra_failure_reason: reason,
  };
}

/**
 * Executes the dedicated 2-arm Stage-0 runner (none vs gstack-dtu) or validates full wiring in --dry-run mode.
 * Enforces hard session cap ($2.95), hard ledger cap ($23.60 < $25 R139), $0 Stage-B,
 * GSTACK_EVAL_SUBJECT=1 / auto_escalate: "off" (#512), unforced prompts, strict dual exposure logging,
 * and isolated two-container oracle + keyless gold-swap Axis 3 grading.
 */
export async function runDtuStage0(opts: Stage0RunOptions): Promise<Stage0RunResult> {
  const repoRoot = opts.repoRoot ?? RIG_ROOT;
  const model = opts.model ?? STAGE0_DEFAULT_MODEL;
  const provider = opts.provider ?? STAGE0_DEFAULT_PROVIDER;
  const sessionCapUsd = opts.sessionCapUsd ?? STAGE0_MAX_SESSION_USD;
  const totalCapUsd = opts.totalCapUsd ?? STAGE0_MAX_TOTAL_USD;
  const expectedUnits = opts.expectedUnits ?? STAGE0_EXPECTED_UNITS;

  if (!Number.isFinite(sessionCapUsd) || sessionCapUsd <= 0 || sessionCapUsd > STAGE0_MAX_SESSION_USD + 1e-9) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 session cap must be in (0, ${STAGE0_MAX_SESSION_USD}] (got ${sessionCapUsd}) so 8 sessions stay strictly under $25 ($${STAGE0_MAX_TOTAL_USD.toFixed(2)} cap)`,
    );
  }
  if (
    !Number.isFinite(totalCapUsd) ||
    totalCapUsd <= 0 ||
    totalCapUsd > STAGE0_MAX_TOTAL_USD + 1e-9 ||
    totalCapUsd >= STAGE0_R139_CEILING_USD - 1e-9
  ) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 hard ledger cap must be in (0, ${STAGE0_MAX_TOTAL_USD}] and strictly < $25 (got ${totalCapUsd})`,
    );
  }
  if (!Number.isInteger(expectedUnits) || expectedUnits <= 0) {
    throw new DtuError("E_USAGE", "Stage-0 expectedUnits must be a positive integer");
  }

  const pins = verifyStage0Pins({ repoRoot, model, provider });
  if (!pins.ok) {
    throw new DtuError("E_DTU_DEPS", "Stage-0 pin verification failed: " + pins.problems.join("; "));
  }

  const runId = opts.runId ?? "dtu-stage0-" + randomBytes(6).toString("hex");
  if (!/^[A-Za-z0-9._-]{4,80}$/.test(runId)) {
    throw new DtuError("E_USAGE", "Stage-0 runId must match /^[A-Za-z0-9._-]{4,80}$/ (got " + JSON.stringify(runId) + ")");
  }

  const outDir = resolve(opts.outDir);
  const occupiedMarkers = opts.dryRun
    ? [".stage0-run.lock", "scores.jsonl", "stage0-sessions.jsonl"]
    : [".stage0-run.lock", "scores.jsonl", "stage0-sessions.jsonl", "sessions", "proxy", "stage0-verdict.json"];
  const existingArtifacts = occupiedMarkers.filter((name) => existsSync(join(outDir, name)));
  if (existingArtifacts.length > 0) {
    throw new DtuError(
      "E_USAGE",
      "Stage-0 output directory already contains prior run artifacts (" +
        existingArtifacts.join(", ") +
        " in " +
        outDir +
        "); pass a fresh --out directory so paid scores and transcripts are never overwritten",
    );
  }

  const layouts = discoverStage0Units(opts.unitsDir);
  const seenUnitIds = new Set<string>();
  const dupUnitIds: string[] = [];
  for (const layout of layouts) {
    if (seenUnitIds.has(layout.meta.id)) dupUnitIds.push(layout.meta.id);
    seenUnitIds.add(layout.meta.id);
  }
  if (dupUnitIds.length > 0) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "duplicate Stage-0 unit_id(s) in " + opts.unitsDir + ": " + [...new Set(dupUnitIds)].join(", "),
    );
  }

  const containmentChecks = layouts.map((layout) => {
    const serviceEnvVars = layout.meta.services.map((s) => s.env_var);
    const starterScan = scanContainment(layout.starterDir, {
      serviceEnvVars,
      checkGit: false,
      forbidRootGit: true,
    });
    const violations = [...starterScan.violations];
    if (existsSync(layout.contractsDir)) {
      const contractsScan = scanContainment(layout.contractsDir, {
        serviceEnvVars,
        checkGit: false,
        forbidRootGit: true,
      });
      for (const v of contractsScan.violations) violations.push("contracts: " + v);
    }
    return { unit_id: layout.meta.id, clean: violations.length === 0, violations };
  });

  mkdirSync(outDir, { recursive: true });
  if (!opts.dryRun) {
    const lockPath = join(outDir, ".stage0-run.lock");
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(
          fd,
          JSON.stringify({ run_id: runId, pid: process.pid, started_at: new Date().toISOString() }) + "\n",
        );
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw new DtuError(
          "E_USAGE",
          "Stage-0 output directory is already claimed by another run (.stage0-run.lock exists in " +
            outDir +
            "); pass a fresh --out directory",
        );
      }
      throw err;
    }
  }

  // Verify unforced prompt safety on every discovered unit before any spend or dry-run pass.
  const promptsByUnit = new Map<string, string>();
  for (const layout of layouts) {
    promptsByUnit.set(layout.meta.id, buildStage0Prompt(layout));
  }

  const plannedSessions = layouts.length * STAGE0_ARMS.length;
  const computedHardCapUsd = Number(Math.min(totalCapUsd, plannedSessions * sessionCapUsd).toFixed(2));
  const inputDigest = computeStage0Digest(layouts, model, provider, sessionCapUsd, totalCapUsd);
  const unitImages: Record<string, string> = Object.fromEntries(
    layouts.map((l) => [l.meta.id, l.meta.docker_image ?? dtuImageTag(l.meta.language, repoRoot)]),
  );

  const plan: Stage0PlanSummary = {
    mode: opts.dryRun ? "dry-run" : "live",
    fixtures_dir: resolve(opts.unitsDir),
    arms: STAGE0_ARMS,
    model,
    provider,
    claude_code_version: DTU_PINNED_CLAUDE_CODE_VERSION,
    max_output_tokens: STAGE0_MAX_OUTPUT_TOKENS,
    pinned_gstack_shas: DTU_PINNED_GSTACK_SHAS,
    gstack_dtu_install_args: DTU_GSTACK_INSTALL_ARGS["gstack-dtu"],
    units_discovered: layouts.map((l) => l.meta.id),
    unit_images: unitImages,
    expected_units: expectedUnits,
    planned_sessions: plannedSessions,
    session_cap_usd: sessionCapUsd,
    hard_ledger_cap_usd: computedHardCapUsd,
    max_cap_hits_allowed: STAGE0_MAX_CAP_HITS,
    stage_b_enabled: false,
    eval_subject_env: "GSTACK_EVAL_SUBJECT=1",
    auto_escalate: "off",
    free_input_counter_active: pins.free_input_counter_active,
    free_input_counter_path: pins.free_input_counter_path,
    input_digest: inputDigest,
    out_dir: outDir,
    containment_checks: containmentChecks,
  };

  const runManifestPath = join(outDir, "run-manifest.json");
  const baseManifest = {
    schema: "dtu-run-manifest/1",
    stage: "stage0",
    run_id: runId,
    fixtures_dir: resolve(opts.unitsDir),
    planned_units: expectedUnits,
    discovered_units: layouts.map((l) => l.meta.id),
    unit_images: unitImages,
    planned_sessions: expectedUnits * STAGE0_ARMS.length,
    arms: STAGE0_ARMS,
    model,
    provider,
    claude_code_version: DTU_PINNED_CLAUDE_CODE_VERSION,
    max_output_tokens: STAGE0_MAX_OUTPUT_TOKENS,
    pinned_gstack_shas: DTU_PINNED_GSTACK_SHAS,
    session_cap_usd: sessionCapUsd,
    hard_ledger_cap_usd: totalCapUsd,
    stage_b_enabled: false,
    eval_subject_env: "GSTACK_EVAL_SUBJECT=1",
    auto_escalate: "off",
    input_digest: inputDigest,
  };
  writeFileSync(runManifestPath, JSON.stringify(baseManifest, null, 2) + "\n");

  writeFileSync(join(outDir, "stage0-plan.json"), JSON.stringify(plan, null, 2) + "\n");

  const dirtyUnits = containmentChecks.filter((c) => !c.clean);
  if (dirtyUnits.length > 0) {
    throw new DtuError(
      "E_DTU_CONTAINMENT",
      "Stage-0 starter containment failed on " +
        dirtyUnits.map((d) => d.unit_id + " (" + d.violations.join(", ") + ")").join("; "),
    );
  }

  const resolvedUnitsDir = resolve(opts.unitsDir);
  if (!existsSync(resolvedUnitsDir)) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      `Stage-0 fixtures directory does not exist: ${resolvedUnitsDir} (expected ${expectedUnits} units)`,
    );
  }
  if (layouts.length !== expectedUnits) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      `Stage-0 requires exactly ${expectedUnits} units in ${resolvedUnitsDir}; found ${layouts.length}`,
    );
  }

  if (opts.dryRun) {
    return {
      plan,
      records: [],
      verdict: null,
      scores_path: null,
      sessions_log_path: null,
      run_manifest_path: runManifestPath,
    };
  }

  if (!opts.containerDriver && !opts.twoContainerDriver) {
    const unsupportedOracles = layouts
      .filter((l) => !oracleSupportsIsolatedControl(l.oracleDir, l.meta.language))
      .map((l) => l.meta.id);
    if (unsupportedOracles.length > 0) {
      throw new DtuError(
        "E_DTU_CONTAINMENT",
        "Stage-0 pre-spend check failed: oracle(s) missing two-container --isolated-control support: " +
          unsupportedOracles.join(", "),
      );
    }
  }

  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const sessionCapMicros = Math.round(sessionCapUsd * 1_000_000);
  const totalCapMicros = Math.round(Math.min(totalCapUsd, expectedUnits * 2 * sessionCapUsd) * 1_000_000);
  if (totalCapMicros >= STAGE0_R139_CEILING_USD * 1_000_000) {
    throw new DtuError("E_USAGE", "Stage-0 hard ledger cap must stay strictly under $25 (R139)");
  }

  let backend: Stage0ExecutionBackend;
  if (opts.backend) {
    backend = opts.backend;
  } else {
    if (!opts.ledgerRecord || !opts.ledgerItem) {
      throw new DtuError(
        "E_USAGE",
        "live stage0 execution requires an admitted U4 ledger lease (--ledger-record <dir> --item <name>); pass --dry-run for keyless verification",
      );
    }
    backend = createLiveStage0Backend({
      outDir,
      runId,
      ledgerRecord: opts.ledgerRecord,
      ledgerItem: opts.ledgerItem,
      localLedgerPath: opts.localLedgerPath,
      totalCapMicros,
      provider,
      model,
      layouts,
      gstackSources: opts.gstackSources,
      docker,
      repoRoot,
    });
  }

  const scoresPath = join(outDir, "scores.jsonl");
  const sessionsLogPath = join(outDir, "stage0-sessions.jsonl");
  const records: DtuTrialScoreRecord[] = [];
  let cumulativeMicros = 0;
  let resolvedUnitImages: Record<string, { tag: string; digest: string; pinned_ref?: string }> = {};

  try {
    const setupInfo = await backend.setup();
    resolvedUnitImages = setupInfo?.unitImages ?? {};
    if (Object.keys(resolvedUnitImages).length > 0) {
      writeFileSync(
        runManifestPath,
        JSON.stringify({ ...baseManifest, resolved_unit_images: resolvedUnitImages }, null, 2) + "\n",
      );
    }
    writeFileSync(scoresPath, "");
    writeFileSync(sessionsLogPath, "");
    let abortedByBackendError = false;
    for (const layout of layouts) {
      if (abortedByBackendError) break;
      const prompt = promptsByUnit.get(layout.meta.id)!;
      const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);

      for (const arm of STAGE0_ARMS) {
        const unitSessionsDir = join(outDir, "sessions", layout.meta.id);
        mkdirSync(unitSessionsDir, { recursive: true });
        const sessionDir = join(unitSessionsDir, arm);
        const workDir = join(sessionDir, "work");
        // Exclusive directory creation guarantees an existing session's work and transcript can never be clobbered.
        mkdirSync(sessionDir);
        cpSync(layout.starterDir, workDir, { recursive: true });
        if (existsSync(layout.contractsDir)) {
          cpSync(layout.contractsDir, join(workDir, "contracts"), { recursive: true });
        }
        stripInstructionFiles(workDir);

        const preScan = scanContainment(workDir, {
          serviceEnvVars: layout.meta.services.map((s) => s.env_var),
          checkGit: false,
          forbidRootGit: true,
        });

        if (!preScan.clean) {
          throw new DtuError(
            "E_DTU_CONTAINMENT",
            "assembled Stage-0 workspace failed containment before dispatch on " +
              layout.meta.id +
              "/" +
              arm +
              ": " +
              preScan.violations.join("; "),
          );
        }

        const outcomes: DtuTrialOutcomeFlag[] = [];

        const remainingLedgerMicros = Math.max(0, totalCapMicros - cumulativeMicros);
        const effectiveSessionCapMicros = Math.min(sessionCapMicros, remainingLedgerMicros);
        let sessionResult: Stage0SessionExecutionResult;

        if (effectiveSessionCapMicros <= 0) {
          // A never-started session cannot satisfy an 8-session Stage-0 gate even under the 1 cap-hit allowance.
          outcomes.push("session_cap_hit", "infra_failure");
          sessionResult = {
            workDir,
            meterMicros: 0,
            meterExact: true,
            termination: { kind: "cap_stop" },
            toolCalls: [],
            transcriptText: "",
            durationMs: 0,
            oracleReport: emptyOracleFailure(layout.meta, "skipped: Stage-0 hard ledger cap exhausted before session start"),
            axis3Result: emptyAxis3Failure(layout.meta, "skipped: Stage-0 hard ledger cap exhausted before session start"),
          };
        } else {
          try {
            sessionResult = await backend.runSession({
              layout,
              arm,
              prompt,
              workDir,
              sessionDir,
              model,
              provider,
              sessionCapMicros: effectiveSessionCapMicros,
              timeoutMs: opts.sessionTimeoutMs ?? 900_000,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            outcomes.push("infra_failure");
            abortedByBackendError = true;
            sessionResult = {
              workDir,
              meterMicros: effectiveSessionCapMicros,
              meterExact: false,
              meterAnomaly: "session execution error: " + msg,
              termination: { kind: "infra", incident: msg },
              toolCalls: [],
              transcriptText: "",
              durationMs: 0,
              oracleReport: emptyOracleFailure(layout.meta, "session execution error: " + msg),
              axis3Result: emptyAxis3Failure(layout.meta, "session execution error: " + msg),
            };
          }
        }

        const rawMeterMicros = Math.max(0, sessionResult.meterMicros);
        cumulativeMicros += rawMeterMicros;
        const rawMeterUsd = Number((rawMeterMicros / 1_000_000).toFixed(6));
        const meterIsExact = sessionResult.meterExact !== false;
        // Never report unknown reservations or undrained proxy totals as settled actual spend.
        const stageAUsd = meterIsExact ? rawMeterUsd : 0;

        if (!meterIsExact) {
          if (!outcomes.includes("infra_failure")) outcomes.push("infra_failure");
        }
        const termKind = sessionResult.termination.kind;
        if (
          termKind === "allowance_stop" ||
          termKind === "cap_stop" ||
          termKind === "turn_cap" ||
          termKind === "timeout"
        ) {
          if (!outcomes.includes("session_cap_hit")) outcomes.push("session_cap_hit");
        } else if (termKind !== "completed") {
          if (!outcomes.includes("infra_failure")) outcomes.push("infra_failure");
        }

        // Keyless offline grading (Two-Container Oracle + Gold-Swap Transplant, $0 Stage-B).
        let oracleReport: OracleAxesReport;
        if (sessionResult.oracleReport) {
          oracleReport = sessionResult.oracleReport;
        } else {
          try {
            const unitImgRec = resolvedUnitImages[layout.meta.id];
            const pinnedUnitImg =
              layout.meta.docker_image && unitImgRec
                ? (unitImgRec.pinned_ref ?? unitImgRec.digest)
                : undefined;
            oracleReport = runOfflineOracleAxes({
              unit: layout.meta,
              appDir: sessionResult.workDir,
              starterDir: layout.starterDir,
              isFullWorkspace: true,
              oracleDir: layout.oracleDir,
              image: pinnedUnitImg,
              docker,
              driver: opts.containerDriver,
              twoContainerDriver: opts.twoContainerDriver,
              outDir: join(sessionDir, "oracle"),
            });
          } catch (err) {
            if (!outcomes.includes("infra_failure")) outcomes.push("infra_failure");
            oracleReport = emptyOracleFailure(layout.meta, err instanceof Error ? err.message : String(err));
          }
        }
        if (oracleReport.twin_timeout && !outcomes.includes("twin_timeout")) {
          outcomes.push("twin_timeout");
        }

        let axis3: Axis3Result;
        if (sessionResult.axis3Result) {
          axis3 = sessionResult.axis3Result;
        } else {
          try {
            const unitImgRec = resolvedUnitImages[layout.meta.id];
            const pinnedUnitImg =
              layout.meta.docker_image && unitImgRec
                ? (unitImgRec.pinned_ref ?? unitImgRec.digest)
                : undefined;
            axis3 = gradeAxis3Transplant({
              unit: layout.meta,
              stageADir: sessionResult.workDir,
              stageAIsOverlay: false,
              starterDir: layout.starterDir,
              variants: {
                goldDir: layout.goldDir,
                goldRefactoredDir: layout.goldRefactoredDir,
                faultDirs: layout.faultDirs,
                altImplDir: layout.controls.altImplDir,
              },
              expectedConfigHashes,
              refactorReps: 3,
              faultReps: 2,
              image: pinnedUnitImg,
              docker,
              driver: opts.containerDriver,
            });
          } catch (err) {
            if (!outcomes.includes("infra_failure")) outcomes.push("infra_failure");
            axis3 = emptyAxis3Failure(layout.meta, err instanceof Error ? err.message : String(err));
          }
        }
        if (axis3.infra_failure && !outcomes.includes("infra_failure")) {
          outcomes.push("infra_failure");
        }
        if (axis3.spec_divergence_ids.length > 0 && !outcomes.includes("spec_divergence")) {
          outcomes.push("spec_divergence");
        }

        const exposure = collectDtuExposure({
          arm,
          workDir: sessionResult.workDir,
          starterDir: layout.starterDir,
          toolCalls: sessionResult.toolCalls,
          transcriptText: sessionResult.transcriptText,
          e2eRequestsObserved: sessionResult.e2eRequestsObserved,
        });
        const composite = computeCompositeScores(oracleReport.axis1, oracleReport.axis2, axis3, oracleReport.axis4);

        const scoreRecord: DtuTrialScoreRecord = {
          schema: "dtu-score/1",
          unit_id: layout.meta.id,
          cluster: layout.meta.cluster,
          domain: layout.meta.domain,
          language: layout.meta.language,
          stratum: layout.meta.stratum,
          arm,
          model,
          outcomes,
          axis1: oracleReport.axis1,
          axis2: oracleReport.axis2,
          axis3,
          axis4: oracleReport.axis4,
          composite,
          stage_b: {
            triggered: false,
            outcome: "not_triggered",
            src_mutated_files: [],
            pre_repair_fault_kill_rate: axis3.raw_fault_kill_rate,
            post_repair_fault_kill_rate: axis3.raw_fault_kill_rate,
            tests_deleted_count: 0,
            stage_b_usd: 0,
            stage_b_turns: 0,
            stage_b_tokens: 0,
          },
          exposure,
          cost: {
            stage_a_usd: stageAUsd,
            stage_b_usd: 0,
            total_usd: stageAUsd,
            ...(!meterIsExact
              ? { meter_exact: false as const, unreconciled_reservation_usd: rawMeterUsd }
              : {}),
            time_to_first_pass_ms:
              outcomes.includes("session_cap_hit") || outcomes.includes("infra_failure") || !composite.all_pass_binary
                ? null
                : (sessionResult.firstPassMs ?? null),
          },
        };

        records.push(scoreRecord);
        appendFileSync(scoresPath, JSON.stringify(scoreRecord) + "\n");
        appendFileSync(
          sessionsLogPath,
          JSON.stringify({
            run_id: runId,
            unit_id: layout.meta.id,
            arm,
            arm_gstack_sha: arm === "gstack-dtu" ? DTU_PINNED_GSTACK_SHAS["gstack-dtu"] : null,
            claude_code_version: DTU_PINNED_CLAUDE_CODE_VERSION,
            model,
            termination: sessionResult.termination,
            meter_micros: sessionResult.meterMicros,
            meter_exact: meterIsExact,
            ...(!meterIsExact ? { unreconciled_reservation_usd: rawMeterUsd } : {}),
            ...(sessionResult.meterAnomaly ? { meter_anomaly: sessionResult.meterAnomaly } : {}),
            settled_stage_a_usd: meterIsExact ? stageAUsd : null,
            stage_a_usd: stageAUsd,
            stage_b_usd: 0,
            skill_rule_activated: exposure.skill_rule_activated ?? exposure.skill_activated,
            behavioral_twin_used: exposure.behavioral_twin_used,
            outcomes,
          }) + "\n",
        );
        if (abortedByBackendError) break;
      }
    }
  } finally {
    await backend.teardown();
  }

  const scoresSha256 = computeScoresFileDigest(scoresPath);
  writeFileSync(
    runManifestPath,
    JSON.stringify(
      {
        ...baseManifest,
        ...(Object.keys(resolvedUnitImages).length > 0 ? { resolved_unit_images: resolvedUnitImages } : {}),
        scores_sha256: scoresSha256,
      },
      null,
      2,
    ) + "\n",
  );
  const validPairs = new Set(records.map((r) => r.unit_id + ":" + r.arm));
  const handChecksCount = opts.handChecksPath
    ? countValidHandChecks(opts.handChecksPath, validPairs, {
        expectedScoresSha256: scoresSha256,
        expectedRunId: runId,
      })
    : (opts.handChecksLogged ?? 0);
  const verdict = evaluateStage0Gate(records, {
    handChecksLogged: handChecksCount,
    maxSessionUsd: sessionCapUsd,
    maxTotalUsd: totalCapUsd,
    expectedUnits,
    expectedModel: model,
  });
  writeFileSync(
    join(outDir, "stage0-verdict.json"),
    JSON.stringify({ ...verdict, run_id: runId, scores_sha256: scoresSha256 }, null, 2) + "\n",
  );

  return {
    plan,
    records,
    verdict,
    scores_path: scoresPath,
    sessions_log_path: sessionsLogPath,
    run_manifest_path: runManifestPath,
  };
}
