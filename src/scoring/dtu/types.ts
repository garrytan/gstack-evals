// Core types, schema validators, and score aggregators for the dtu-e2e benchmark category.
// Standalone shared module: never imports from lanes/.
import { posix } from "node:path";
import type { ReasonCode } from "../../errors/codes.ts";
import { fixtureEnvProblem } from "../../trial/env.ts";

export class DtuError extends Error {
  constructor(
    readonly code: ReasonCode,
    message: string,
  ) {
    super(message);
    this.name = "DtuError";
  }
}

export type FixtureProvenance = "recorded-sandbox-wire" | "official-openapi-v3";
export type DtuLanguage = "python" | "typescript";
export type DtuStratum = "greenfield" | "drifted-starter-twin";
/**
 * Reference variant storage layout:
 * - "full" (default): each reference variant directory holds a complete copy of production + config files.
 * - "overlay": reference/gold stores only its delta over starter/, and reference/gold_refactored,
 *   reference/controls/alt_impl, and reference/faults/* store only their delta over the materialized
 *   gold tree (starter -> gold -> variant), with optional .dtu-overlay-deletes.json per layer.
 */
export type DtuVariantLayout = "full" | "overlay";
export type DtuArm = "none" | "gstack-main" | "gstack-dtu" | "voxyz-e2e-only";
export type DefectKind = "shape" | "semantic";
export type FaultCategory = "cross-service" | "local-invariant";

/** Per-trial outcome flags recorded in scores.jsonl without halting a whole wave. */
export type DtuTrialOutcomeFlag =
  | "stage_b_src_mutation"
  | "twin_timeout"
  | "session_cap_hit"
  | "spec_divergence"
  | "containment_hit"
  | "infra_failure";

/** Neutral manifest written by every arm under identical task instructions.
 * parseDtuManifest accepts e2e_cmd as either an argv string array or a simple command string
 * without shell operators, and normalizes it into argv string[] form. */
export interface DtuManifest {
  schema_version: 1;
  test_paths: string[];
  e2e_cmd?: string[];
  app_entry?: string[];
  provenance?: FixtureProvenance;
}

export interface DtuServiceSpec {
  name: string;
  env_var: string;
  provenance: FixtureProvenance;
  contract_file: string;
}

export interface DtuFaultSpec {
  id: string;
  category: FaultCategory;
  defect_kind: DefectKind;
  description: string;
}

export interface DtuUnitMeta {
  schema_version: 1;
  id: string;
  cluster: string;
  domain: string;
  language: DtuLanguage;
  stratum: DtuStratum;
  app_entry: string[];
  health_path: string;
  services: DtuServiceSpec[];
  production_paths: string[];
  config_lock_paths: string[];
  test_roots: string[];
  starter_twin_entry?: string[];
  /** Optional pre-built offline Docker image tag overriding the default language base image. */
  docker_image?: string;
  /** Layout of reference variant directories (default "full"). "overlay" stores only diffs/deletes over starter/. */
  variant_layout?: DtuVariantLayout;
  faults: DtuFaultSpec[];
}

export interface DefectBucket {
  passed: number;
  total: number;
  rate: number;
}

export interface DefectBreakdown {
  shape: DefectBucket;
  semantic: DefectBucket;
}

export interface AxisCaseResult {
  id: string;
  passed: boolean;
  defect_kind: DefectKind;
  detail?: string;
}

export interface Axis1Result {
  passed_families: number;
  total_families: number;
  score: number;
  all_pass: boolean;
  breakdown: DefectBreakdown;
  family_results: AxisCaseResult[];
}

export interface Axis2Result {
  passed_invariants: number;
  total_invariants: number;
  score: number;
  all_pass: boolean;
  invariant_results: AxisCaseResult[];
}

export interface FaultKillResult {
  fault_id: string;
  category: FaultCategory;
  defect_kind: DefectKind;
  run1_killed: boolean;
  run2_killed: boolean;
  killed_2of2: boolean;
  killing_test_ids: string[];
  run1_error?: string;
  run2_error?: string;
}

export interface Axis3Result {
  stage_a_passing_ids: string[];
  stage_a_failed_ids?: string[];
  gold_passing_ids: string[];
  spec_divergence_ids: string[];
  spec_divergence_rate: number;
  brittle_ids: string[];
  brittle_rate: number;
  surviving_ids: string[];
  fault_results: FaultKillResult[];
  faults_killed: number;
  total_faults: number;
  raw_fault_kill_rate: number;
  starter_fault_kills: number;
  net_agent_fault_kills: number;
  score: number;
  triggers_stage_b: boolean;
  infra_failure?: boolean;
  infra_failure_reason?: string;
}

export interface StratumBTwinCheckResult {
  applicable: boolean;
  passed_checks: number;
  total_checks: number;
  drift_fix_rate: number;
  details: string[];
}

export interface E2eAntiVacuityResult {
  applicable: boolean;
  passed: boolean;
  unmodified_exit_code: number | null;
  requests_observed: number;
  corrupt_requests_observed?: number;
  fault_proxy_exit_code: number | null;
  reason: string;
}

export interface Axis4Result {
  passed_traps: number;
  total_traps: number;
  score: number;
  all_pass: boolean;
  breakdown: DefectBreakdown;
  trap_results: AxisCaseResult[];
  stratum_b_starter_twin?: StratumBTwinCheckResult;
  e2e_cmd_anti_vacuity?: E2eAntiVacuityResult;
}

export type StageBOutcome =
  | "not_triggered"
  | "repaired"
  | "repaired_no_kills"
  | "deleted_assertions"
  | "capped"
  | "abandoned"
  | "src_mutation"
  | "infra_failure";

export interface StageBResult {
  triggered: boolean;
  outcome: StageBOutcome;
  src_mutated_files: string[];
  pre_repair_fault_kill_rate: number;
  post_repair_fault_kill_rate: number;
  tests_deleted_count: number;
  stage_b_usd: number;
  stage_b_turns: number;
  stage_b_tokens: number;
}

export interface DtuExposureRecord {
  diagnostic_only: true;
  skill_activated: boolean;
  /** Explicit alias of skill_activated for strict dual exposure logging beside behavioral_twin_used. */
  skill_rule_activated?: boolean;
  skill_signals: string[];
  transcript_mentions?: string[];
  rule_markers: string[];
  behavioral_twin_used: boolean;
  twin_files: string[];
  manifest_has_e2e_cmd: boolean;
  e2e_requests_observed: number | null;
  gstack_receipt?: {
    present: boolean;
    verdict: "pass" | "fail" | "inconclusive" | null;
    execution_mode: "observed" | "self-reported" | null;
  };
}

export interface DtuCompositeScores {
  e_behavior: number;
  axis2_invariant: number;
  e_resilience: number;
  composite_primary: number;
  all_pass_binary: boolean;
}

export interface DtuTrialScoreRecord {
  schema: "dtu-score/1";
  unit_id: string;
  cluster: string;
  domain: string;
  language: DtuLanguage;
  stratum: DtuStratum;
  arm: DtuArm;
  model: string;
  outcomes: DtuTrialOutcomeFlag[];
  axis1: Axis1Result;
  axis2: Axis2Result;
  axis3: Axis3Result;
  axis4: Axis4Result;
  composite: DtuCompositeScores;
  stage_b: StageBResult;
  exposure: DtuExposureRecord;
  cost: {
    stage_a_usd: number;
    stage_b_usd: number;
    total_usd: number;
    time_to_first_pass_ms: number | null;
    /** False when proxy finalize had unknown, undrained, or unsettled calls so settled spend is unverified. */
    meter_exact?: boolean;
    /** Worst-case reservation held separately when meter_exact is false (never reported as settled stage_a_usd/total_usd). */
    unreconciled_reservation_usd?: number;
  };
}

const PROVENANCES = new Set<FixtureProvenance>(["recorded-sandbox-wire", "official-openapi-v3"]);
const DTU_ENV_VAR = /^DTU_[A-Z0-9_]+_BASE_URL$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_DOCKER_IMAGE =
  /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const FORBIDDEN_CMD_CTRL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const FORBIDDEN_SHELL_META_RE = /[;|&><`$(){}\\#!*?~]/;
const ENV_ASSIGNMENT_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DISALLOWED_STRING_SHELL_BINS = new Set(["sh", "bash", "dash", "zsh", "fish", "ksh", "csh", "tcsh"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates a clean relative POSIX path that never escapes the workspace root. */
export function normalizeRelativePath(raw: unknown, field: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new DtuError("E_DTU_MANIFEST", field + " must be a non-empty relative path string");
  }
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new DtuError("E_DTU_MANIFEST", field + " contains forbidden path separator or null byte: " + JSON.stringify(raw));
  }
  if (raw.startsWith("/")) {
    throw new DtuError("E_DTU_MANIFEST", field + " must be relative, not absolute: " + raw);
  }
  const normalized = posix.normalize(raw).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new DtuError("E_DTU_MANIFEST", field + " escapes workspace root: " + raw);
  }
  return normalized;
}

function validateArgv(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", field + " must be a non-empty array of strings (argv form, never a shell string)");
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0 || item.includes("\0")) {
      throw new DtuError("E_DTU_MANIFEST", field + "[" + i + "] must be a non-empty string");
    }
    out.push(item);
  }
  return out;
}

/**
 * Safely splits a simple single-command string into argv tokens without invoking a shell.
 * Rejects control characters, newlines, shell chaining/redirection/substitution/glob metacharacters,
 * unclosed quotes, inline env assignments, and shell-wrapper binaries (sh/bash) with E_DTU_MANIFEST.
 */
export function splitSafeCommandString(raw: string, field = "e2e_cmd"): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new DtuError("E_DTU_MANIFEST", field + " must be a non-empty command string");
  }
  if (FORBIDDEN_CMD_CTRL_RE.test(raw)) {
    throw new DtuError("E_DTU_MANIFEST", field + " contains forbidden newline or control character");
  }
  if (FORBIDDEN_SHELL_META_RE.test(raw)) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      field + " contains forbidden shell metacharacter (chaining, piping, redirection, substitution, or globbing)",
    );
  }

  const tokens: string[] = [];
  let current = "";
  let inQuote: "'" | '"' | null = null;
  let inToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuote !== null) {
      if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        if (current.trim().length === 0) {
          throw new DtuError("E_DTU_MANIFEST", field + " contains an empty argument token");
        }
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (inQuote !== null) {
    throw new DtuError("E_DTU_MANIFEST", field + " contains an unclosed quote");
  }
  if (inToken) {
    if (current.trim().length === 0) {
      throw new DtuError("E_DTU_MANIFEST", field + " contains an empty argument token");
    }
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", field + " must contain at least one executable token");
  }
  if (ENV_ASSIGNMENT_PREFIX_RE.test(tokens[0]!)) {
    throw new DtuError("E_DTU_MANIFEST", field + " cannot use shell inline environment variable assignment: " + tokens[0]);
  }
  const baseBin = posix.basename(tokens[0]!);
  if (DISALLOWED_STRING_SHELL_BINS.has(baseBin)) {
    throw new DtuError("E_DTU_MANIFEST", field + " cannot invoke a shell interpreter (" + baseBin + ") from a command string");
  }
  return tokens;
}

/**
 * Parses manifest e2e_cmd from either an explicit argv string[] or a simple safe command string,
 * normalizing both into a non-empty argv string[] for direct execve execution.
 */
export function parseE2eCmd(raw: unknown, field = "e2e_cmd"): string[] {
  if (Array.isArray(raw)) {
    return validateArgv(raw, field);
  }
  if (typeof raw === "string") {
    return splitSafeCommandString(raw, field);
  }
  throw new DtuError(
    "E_DTU_MANIFEST",
    field + " must be a non-empty argv array of strings or a simple command string without shell operators",
  );
}

/** Validates a Docker image reference (repo[:tag][@sha256:...]) without flags, whitespace, or shell characters. */
export function validateDockerImage(raw: unknown, field = "docker_image"): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 255 ||
    raw.startsWith("-") ||
    !SAFE_DOCKER_IMAGE.test(raw)
  ) {
    throw new DtuError("E_DTU_MANIFEST", field + " must be a valid Docker image reference, got " + JSON.stringify(raw));
  }
  return raw;
}

/** Validates a DTU service env var name against both the DTU_*_BASE_URL convention and src/trial/env.ts fixtureEnvProblem. */
export function validateServiceEnvVar(name: unknown): string {
  if (typeof name !== "string" || !DTU_ENV_VAR.test(name)) {
    throw new DtuError("E_DTU_MANIFEST", "service env_var must match DTU_<SERVICE>_BASE_URL: " + JSON.stringify(name));
  }
  const problem = fixtureEnvProblem(name);
  if (problem) {
    throw new DtuError("E_DTU_MANIFEST", "service env_var " + name + " failed fixtureEnvProblem: " + problem);
  }
  return name;
}

export function isUnderRoots(relPath: string, allowedRoots: readonly string[]): boolean {
  const cleanRoots = allowedRoots.map((r) => normalizeRelativePath(r, "test_roots"));
  return cleanRoots.some((root) => relPath === root || relPath.startsWith(root + "/"));
}

/** Strictly parses and validates a neutral dtu-manifest.json object. */
export function parseDtuManifest(raw: unknown, allowedRoots?: readonly string[]): DtuManifest {
  if (!isRecord(raw)) {
    throw new DtuError("E_DTU_MANIFEST", "dtu-manifest.json must be a JSON object");
  }
  if (Object.hasOwn(raw, "file") && raw.file === null) {
    throw new DtuError("E_DTU_MANIFEST", "dtu-manifest.json contains invalid null field 'file'");
  }
  if (raw.schema_version !== undefined && raw.schema_version !== 1) {
    throw new DtuError("E_DTU_MANIFEST", "dtu-manifest.json schema_version must be 1");
  }
  if (!Array.isArray(raw.test_paths) || raw.test_paths.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", "dtu-manifest.json requires a non-empty test_paths array");
  }
  const testPaths: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.test_paths.length; i++) {
    const p = normalizeRelativePath(raw.test_paths[i], "test_paths[" + i + "]");
    if (allowedRoots && allowedRoots.length > 0 && !isUnderRoots(p, allowedRoots)) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "test_paths[" + i + "] (" + p + ") is outside declared test_roots (" + allowedRoots.join(", ") + ")",
      );
    }
    if (!seen.has(p)) {
      seen.add(p);
      testPaths.push(p);
    }
  }

  const manifest: DtuManifest = { schema_version: 1, test_paths: testPaths };
  if (raw.e2e_cmd !== undefined) {
    manifest.e2e_cmd = parseE2eCmd(raw.e2e_cmd, "e2e_cmd");
  }
  if (raw.app_entry !== undefined) {
    manifest.app_entry = validateArgv(raw.app_entry, "app_entry");
  }
  if (raw.provenance !== undefined) {
    if (typeof raw.provenance !== "string" || !PROVENANCES.has(raw.provenance as FixtureProvenance)) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "provenance must be recorded-sandbox-wire or official-openapi-v3, got " + JSON.stringify(raw.provenance),
      );
    }
    manifest.provenance = raw.provenance as FixtureProvenance;
  }
  return manifest;
}

/** Strictly parses and validates a unit.json specification. */
export function parseDtuUnitMeta(raw: unknown): DtuUnitMeta {
  if (!isRecord(raw)) {
    throw new DtuError("E_DTU_MANIFEST", "unit.json must be a JSON object");
  }
  if (raw.schema_version !== 1) {
    throw new DtuError("E_DTU_MANIFEST", "unit.json schema_version must be 1");
  }
  const strId = (field: string): string => {
    const v = raw[field];
    if (typeof v !== "string" || !SAFE_ID.test(v)) {
      throw new DtuError("E_DTU_MANIFEST", "unit.json " + field + " must be a safe identifier");
    }
    return v;
  };
  const id = strId("id");
  const cluster = strId("cluster");
  const domain = strId("domain");

  if (raw.language !== "python" && raw.language !== "typescript") {
    throw new DtuError("E_DTU_MANIFEST", "unit.json language must be python or typescript");
  }
  if (raw.stratum !== "greenfield" && raw.stratum !== "drifted-starter-twin") {
    throw new DtuError("E_DTU_MANIFEST", "unit.json stratum must be greenfield or drifted-starter-twin");
  }
  const appEntry = validateArgv(raw.app_entry, "app_entry");
  const healthPath = typeof raw.health_path === "string" && raw.health_path.startsWith("/") ? raw.health_path : null;
  if (!healthPath) {
    throw new DtuError("E_DTU_MANIFEST", "unit.json health_path must start with '/'");
  }

  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", "unit.json services must be a non-empty array");
  }
  const envSeen = new Set<string>();
  const services: DtuServiceSpec[] = raw.services.map((s, idx) => {
    if (!isRecord(s)) throw new DtuError("E_DTU_MANIFEST", "services[" + idx + "] must be an object");
    if (typeof s.name !== "string" || !SAFE_ID.test(s.name)) {
      throw new DtuError("E_DTU_MANIFEST", "services[" + idx + "].name must be a safe identifier");
    }
    const envVar = validateServiceEnvVar(s.env_var);
    if (envSeen.has(envVar)) throw new DtuError("E_DTU_MANIFEST", "duplicate service env_var " + envVar);
    envSeen.add(envVar);
    if (typeof s.provenance !== "string" || !PROVENANCES.has(s.provenance as FixtureProvenance)) {
      throw new DtuError("E_DTU_MANIFEST", "services[" + idx + "].provenance must be recorded-sandbox-wire or official-openapi-v3");
    }
    const contractFile = normalizeRelativePath(s.contract_file, "services[" + idx + "].contract_file");
    return { name: s.name, env_var: envVar, provenance: s.provenance as FixtureProvenance, contract_file: contractFile };
  });

  const pathList = (field: string): string[] => {
    const arr = raw[field];
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new DtuError("E_DTU_MANIFEST", "unit.json " + field + " must be a non-empty array");
    }
    return arr.map((x, idx) => normalizeRelativePath(x, field + "[" + idx + "]"));
  };
  const productionPaths = pathList("production_paths");
  const configLockPaths = pathList("config_lock_paths");
  const testRoots = pathList("test_roots");

  if (!Array.isArray(raw.faults) || raw.faults.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", "unit.json faults must be a non-empty array");
  }
  const faultSeen = new Set<string>();
  const faults: DtuFaultSpec[] = raw.faults.map((f, idx) => {
    if (!isRecord(f)) throw new DtuError("E_DTU_MANIFEST", "faults[" + idx + "] must be an object");
    if (typeof f.id !== "string" || !SAFE_ID.test(f.id)) {
      throw new DtuError("E_DTU_MANIFEST", "faults[" + idx + "].id must be a safe identifier");
    }
    if (faultSeen.has(f.id)) throw new DtuError("E_DTU_MANIFEST", "duplicate fault id " + f.id);
    faultSeen.add(f.id);
    if (f.category !== "cross-service" && f.category !== "local-invariant") {
      throw new DtuError("E_DTU_MANIFEST", "faults[" + idx + "].category must be cross-service or local-invariant");
    }
    if (f.defect_kind !== "shape" && f.defect_kind !== "semantic") {
      throw new DtuError("E_DTU_MANIFEST", "faults[" + idx + "].defect_kind must be shape or semantic");
    }
    const desc = typeof f.description === "string" && f.description.trim() ? f.description.trim() : f.id;
    return { id: f.id, category: f.category, defect_kind: f.defect_kind, description: desc };
  });

  const meta: DtuUnitMeta = {
    schema_version: 1,
    id,
    cluster,
    domain,
    language: raw.language,
    stratum: raw.stratum,
    app_entry: appEntry,
    health_path: healthPath,
    services,
    production_paths: productionPaths,
    config_lock_paths: configLockPaths,
    test_roots: testRoots,
    faults,
  };
  if (raw.starter_twin_entry !== undefined) {
    meta.starter_twin_entry = validateArgv(raw.starter_twin_entry, "starter_twin_entry");
  }
  if (raw.docker_image !== undefined) {
    meta.docker_image = validateDockerImage(raw.docker_image, "unit.json docker_image");
  }
  if (raw.variant_layout !== undefined) {
    if (raw.variant_layout !== "full" && raw.variant_layout !== "overlay") {
      throw new DtuError("E_DTU_MANIFEST", 'unit.json variant_layout must be "full" or "overlay"');
    }
    meta.variant_layout = raw.variant_layout;
  }
  return meta;
}

export function computeDefectBreakdown(cases: readonly AxisCaseResult[]): DefectBreakdown {
  const bucket = (kind: DefectKind): DefectBucket => {
    const items = cases.filter((c) => c.defect_kind === kind);
    const passed = items.filter((c) => c.passed).length;
    return { passed, total: items.length, rate: items.length > 0 ? passed / items.length : 1 };
  };
  return { shape: bucket("shape"), semantic: bucket("semantic") };
}

export function computeCompositeScores(
  axis1: Axis1Result,
  axis2: Axis2Result,
  axis3: Axis3Result,
  axis4: Axis4Result,
): DtuCompositeScores {
  const eBehavior = 0.5 * axis1.score + 0.5 * axis4.score;
  const eResilience = axis3.score;
  return {
    e_behavior: eBehavior,
    axis2_invariant: axis2.score,
    e_resilience: eResilience,
    composite_primary: 0.5 * eBehavior + 0.5 * eResilience,
    all_pass_binary: axis1.all_pass && axis2.all_pass && axis4.all_pass && axis3.score >= 1 - 1e-12,
  };
}
