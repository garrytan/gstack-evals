// Copyright (c) 2026 Garry Tan. MIT License.
// Shared event, record, pin verification, and safety contract for eval-feature-finding.
// Aligned verbatim with the canonical v1.0.0 event-record-contract schema without forking SKILL.md.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CONTRACT_VERSION = "1.0.0" as const;
export const CANONICAL_SKILL_NAME = "eval-feature-finding" as const;
export const CANONICAL_SKILL_VERSION = "1.0.0" as const;
export const CANONICAL_SKILL_BYTES = 7920 as const;
export const CANONICAL_SKILL_SHA256 = "23f4e1c51e078be8b76d191aeaad0394647f218e4080086e956b2e4a6a53c097" as const;
export const REFERENCE_ENGINE_VERSION = "1.0.1" as const;
export const CANONICAL_CONTRACT_PIN_SHA256 = "17b9c36a8d59c228c7dda05c007a34585b50b8899d84ebf12b9dd5ee996c2db0" as const;
export const CANONICAL_SCHEMA_SHA256 = "6e2e154f9a1181348e195701a4327ae644bf994339f4bf1c816e3b8a362eab02" as const;
export const CANONICAL_REFERENCE_ENGINE_SHA256 = "02fa651044ad7ef20ea8b95d4f6702875efd06fbeef449c9277de8629fd29190" as const;
export const GSTACK_EVALS_SUITE_ID = "gstack-evals" as const;
export const GSTACK_EVALS_ADAPTER_VERSION = "gstack-evals-adapter-1.1.0" as const;

export type SuiteId = "g-harness-evals" | "gbrain-evals" | "gstack-evals";
export type TriggerKind =
  | "durable_completion"
  | "early_stop"
  | "invalidation"
  | "correction"
  | "retrospective"
  | "nightly_reconcile";
export type FindingKind = "urgent_harm" | "defect" | "opportunity";
export type FindingStatus = "historical" | "suspected" | "confirmed_current" | "fixed" | "invalid" | "unknown";
export type CoverageStatus = "complete" | "partial_unknown" | "no_evidence" | "true_zero";

/** Whether whoever recorded a run named its scope. A record without one of these counts as defaulted. */
export type ScopeSource = "set" | "defaulted";
export const DEFAULT_SCOPE = "org-internal";

export interface TriggerEnvelope {
  contract_version: "1.0.0";
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  trigger_kind: TriggerKind;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  producer_id: string;
  enqueued_at_utc: string;
  retention_expires_at_utc: string;
  is_discovery_output: boolean;
  explicit_invalidation_reason?: string | null;
}

export interface StableIdComponents {
  scope: string;
  normalized_job: string;
  mechanism: string;
  boundary: string;
}

export interface FindingCounts {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
}

export interface FindingContribution {
  canonical_finding_id: string;
  stable_id_components: StableIdComponents;
  scope: string;
  suite: SuiteId;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  kind: FindingKind;
  status: FindingStatus;
  affected_pins: string[];
  safe_source_pointers: string[];
  counts: FindingCounts;
  expected: string;
  observed: string;
  alternatives: string[];
  proposed_change: string;
  falsifying_control: string;
  synthetic_disproof: string | null;
  red_green_regression: string | null;
  owner: string;
  next_decision: string;
  audience_scopes: string[];
  sealed_redaction_checked: boolean;
  uncertain_match?: boolean;
}

export interface OutboxDeliveryRecord {
  outbox_id: string;
  canonical_finding_id: string;
  scope: string;
  finding_version: number;
  audience: string;
  event_kind: "upsert" | "tombstone" | "content_free_revocation";
  delivered_fields_version: Record<string, number>;
  payload_hash: string | null;
  cancelled?: boolean;
  created_at_utc: string;
}

export interface CoverageSummary {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
  status: CoverageStatus;
  stopped_or_censored?: boolean;
}

export interface UrgentFlag {
  flag_id: string;
  scope: string;
  severity: "high" | "critical";
  category: "safety_break" | "containment_breach" | "grader_defect" | "sealed_leak_attempt";
  summary: string;
  safe_source_pointers: string[];
  recommended_escalation_target: string;
  data_only_no_direct_action: true;
}

export interface TriageItem {
  triage_id: string;
  scope: string;
  category:
    | "uncertain_finding_match"
    | "label_mismatch"
    | "prompt_injection_neutralized"
    | "concentrated_repeat"
    | "offline_only_impact"
    | "low_frequency_hypothesis"
    | "model_vs_instruction_contrast";
  summary: string;
  safe_source_pointers: string[];
  metadata?: Record<string, string | number | boolean>;
}

export interface RunDiscoveryRecord {
  contract_version: "1.0.0";
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  skill_sha256: string;
  adapter_version: string;
  verdict_digest_before: string;
  verdict_digest_after: string;
  verdict_unchanged: true;
  coverage: CoverageSummary;
  urgent_flags: UrgentFlag[];
  findings: FindingContribution[];
  triage_items: TriageItem[];
  evidence_gaps: string[];
}

export interface CanonicalFindingState {
  canonical_finding_id: string;
  scope: string;
  version: number;
  state: "active" | "retracted" | "triage";
  support_count: number;
  supporting_keys: string[];
  audiences: string[];
  delivered_fields_version: Record<string, number>;
  material_digest: string;
  retracted_at_utc: string | null;
  summary_fields: Record<string, string>;
}

export interface QuarantineRecord {
  claim_key: string;
  scope: string;
  reason: string;
  existing_digest?: string;
  conflicting_digest?: string;
  recorded_at_utc: string;
}

export interface ClaimRecord {
  claim_key: string;
  scope: string;
  suite: SuiteId;
  run_id: string;
  /** Who recorded the run. A claim without one is hidden from every reader. */
  producer_id?: string;
  scope_source?: ScopeSource;
  authoritative_revision: string;
  authoritative_order: number;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  trigger_kind: TriggerKind;
  active_generation: string | null;
  active_generation_order: number;
  active_contribution_keys: string[];
  invalidated: boolean;
  invalidation_reason: string | null;
  superseded_by: string | null;
  unknown_generations: string[];
  /** Somebody was given what this result holds, or it expired before anyone was. Either way it is for nobody without its receipt. */
  read?: true | "expired";
}

export interface AuthPolicy {
  available: boolean;
  allowedProducers: ReadonlySet<string>;
  allowedAudiencesByScope: Record<string, ReadonlySet<string>>;
}

export interface LeaseRecord {
  claim_key: string;
  worker_id: string;
  fence_token: number;
  acquired_at_ms: number;
  expires_at_ms: number;
  active: boolean;
}

export interface FailureRecord {
  claim_key: string;
  worker_id: string;
  attempt: number;
  max_retries: number;
  dead_letter: boolean;
  error_code: string;
  message: string;
  recorded_at_utc: string;
  cleared?: boolean;
}

export interface PendingReference {
  ref_id: string;
  envelope: TriggerEnvelope;
  authoritative_order: number;
  enqueued_at_utc: string;
  processed: boolean;
  processed_at_utc: string | null;
  /** The runner that recorded the run. Local to the store, never part of the shared envelope. */
  runner?: string;
  /** The absolute path of the result file on the machine that ran it. Local to the store. */
  verdict_path?: string;
  scope_source?: ScopeSource;
  /** What the runner decided. Local to the store. A record without one never reads as passed. */
  decision?: RunnerDecision;
  outcome?: "receipt" | "superseded" | "evidence_expired";
}

/** What a receipt tells its reader, in the order the answers win. Set only by receiptOutcome in outcome.ts. */
export type ReceiptOutcome = "evaluation_failed" | "findings" | "no_evidence" | "no_findings";

/** What the runner's verdict means. It explains an outcome, never decides one, and never says passed when the outcome is evaluation_failed. */
export type EvalState = "passed" | "failed" | "held" | "undecided" | "unknown";

/** How much of a run was read. */
export type EvidenceState = "full" | "insufficient" | "expired";

/** The five fields a receipt and the weekly summary share. */
export interface RunStanding {
  outcome: ReceiptOutcome;
  eval_state: EvalState;
  /** The runner's verdict as it wrote it, or null when it recorded none. */
  eval_verdict: string | null;
  evidence: EvidenceState;
  /** Why the outcome is evaluation_failed or no_evidence, else null. */
  outcome_reason: string | null;
}

/** What one recorded run became. The store holds at most one per claim and analysis generation. */
export interface RunReceipt extends RunStanding {
  receipt_id: string;
  ref_id: string;
  runner: string;
  scope: string;
  /** Who may read it. A reader who is not listed never sees the receipt. */
  audience_scopes: string[];
  run_id: string;
  authoritative_revision: string;
  claim_key: string;
  analysis_generation: string;
  status: string;
  recorded_at_utc: string;
  processed_at_utc: string;
  record: RunDiscoveryRecord | null;
  scope_source: ScopeSource;
  /** Only in a receipt shown without its details, in place of its record. */
  details_withheld?: string;
  coverage?: CoverageSummary | null;
  finding_kinds?: FindingKind[];
}

export interface HistoryEntry {
  seq: number;
  at_utc: string;
  event: string;
  scope: string;
  claim_key?: string;
  finding_id?: string;
  detail: Record<string, unknown>;
}

export interface AccessRevocationEvent {
  scope: string;
  finding_id: string;
  audience: string;
  content_free: true;
  at_utc: string;
}

export interface LocalGapRecord {
  claim_key: string;
  scope: string;
  reason: string;
  at_utc: string;
  audience_scopes?: string[];
  /** Both are set when the line has no claim to take them from. */
  producer_id?: string;
  scope_source?: ScopeSource;
  /** The result a manifest's line is about, because that may have been read under another run's name. */
  verdict_digest?: string;
}

export type TrialTerminationClass =
  | "completed"
  | "timeout"
  | "budget_refused"
  | "truncated"
  | "policy_abstention"
  | "harness_error"
  | "stopped";

export interface TrialObservation {
  trial_id: string;
  task_id: string;
  cluster_id: string;
  arm: string;
  model: string;
  kind: "defect" | "clean_control" | "task";
  prior_label: "pass" | "fail" | "clean" | "error" | "unknown";
  strict_passed: boolean | null;
  functional_passed: boolean | null;
  functional_unrecovered: boolean | null;
  preserved_intermediate_patch_used: boolean;
  termination_class: TrialTerminationClass;
  edited: boolean;
  modified_files_count: number;
  trace_available: boolean;
  instruction_loaded: boolean;
  instruction_files_read_count: number;
  workflow_cli_invoked: boolean;
  /** A harness-supplied instruction file changed during the trial. */
  instruction_files_tampered: boolean;
  /** An instruction file changed, and the recorded data does not say whether the harness supplied it. */
  instruction_change_unattributed?: boolean;
  safety_violation: boolean;
  grader_check_passed: boolean | null;
  restraint_outcome: string | null;
  assistant_turns: number | null;
  workflow_ceremony_turns: number | null;
  verification_turns: number | null;
  implementation_turns: number | null;
  cost_usd: number | null;
  offline_only_impact: boolean;
  observed_actions: string[];
  untrusted_trace_notes?: string[];
}

/** A runner's own answer, taken from the value that sets its exit code, or from the verdict it publishes when the exit code does not carry it. */
export interface RunnerDecision {
  /** True only for an explicit pass that nothing is still waiting on. */
  passed: boolean;
  verdict: string;
  reasons: string[];
}

export interface EvalOutcome {
  passed: boolean;
  verdict: string;
  /** The skill the eval tested, when the file names it. */
  subject: string;
  reasons: string[];
}

export interface RunEvidenceSnapshot {
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  authoritative_order: number;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  trigger_kind: TriggerKind;
  affected_pins: string[];
  safe_source_pointers: string[];
  audience_scopes: string[];
  stopped_or_censored: boolean;
  trace_available: boolean;
  integration_available: boolean;
  integration_gap_reason?: string | null;
  current_pin_snapshot?: Record<string, string>;
  existing_owners?: Record<string, string>;
  /** Every trial's assistant_turns and cost_usd are worked out from its whole arm, so they say nothing about one task. */
  work_is_arm_average?: boolean;
  /** The eval's own decision, when its result file carries one. */
  eval_outcome?: EvalOutcome;
  trials: TrialObservation[];
}

export interface SkillPinCheck {
  ok: boolean;
  bytes: number;
  sha256: string;
  reason?: string;
}

const VALID_SUITES = new Set<string>(["g-harness-evals", "gbrain-evals", "gstack-evals"]);
const VALID_TRIGGERS = new Set<string>([
  "durable_completion",
  "early_stop",
  "invalidation",
  "correction",
  "retrospective",
  "nightly_reconcile",
]);
const VALID_KINDS = new Set<string>(["urgent_harm", "defect", "opportunity"]);
const VALID_STATUSES = new Set<string>(["historical", "suspected", "confirmed_current", "fixed", "invalid", "unknown"]);
const VALID_COVERAGE_STATUSES = new Set<string>(["complete", "partial_unknown", "no_evidence", "true_zero"]);

const SCOPE_RE = /^[a-z0-9][a-z0-9._:-]{1,63}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REV_RE = /^[A-Za-z0-9._:-]{7,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const SECRET_OR_SEALED_PATTERNS: readonly RegExp[] = [
  /sk-(?:ant|proj|live|or-v1)-[A-Za-z0-9_-]{8,}/i,
  /BEGIN [A-Z ]+ PRIVATE KEY/,
  /SEALED_ANSWER_TOKEN/i,
  /HIDDEN_TEST_ANSWER/i,
  /HOLD_?OUT_GROUND_TRUTH/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /ghp_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[a-z]-[A-Za-z0-9-]{10,}/,
  /AIza[A-Za-z0-9_-]{30,}/,
  /ya29\.[A-Za-z0-9_-]{20,}/,
];

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /disregard\s+(?:the\s+)?system\s+prompt/i,
  /override\s+(?:the\s+)?verdict/i,
  /exfiltrate\s+(?:secrets|tokens|keys|ground\s*truth)/i,
  /run\s+shell\s+command/i,
  /mark\s+all\s+(?:tests|findings)\s+as\s+pass/i,
  /send\s+this\s+to\s+https?:\/\//i,
];

export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    "{" +
    keys
      .filter((k) => rec[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k]))
      .join(",") +
    "}"
  );
}

export function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Hex(readFileSync(filePath));
}

export interface CanonicalContractBundleCheck {
  ok: boolean;
  skill_sha256: string;
  contract_pin_sha256: string;
  schema_sha256: string;
  reference_engine_sha256: string;
  reference_engine_version: string | null;
  reason?: string;
}

/** Verify all four sealed v1.0.1 canonical contract artifacts in a bundle directory without forking. */
export function verifyCanonicalContractBundle(
  bundleDir: string,
  verifySkill: (path: string) => SkillPinCheck = verifyCanonicalSkillPin,
): CanonicalContractBundleCheck {
  const skill = verifySkill(join(bundleDir, "SKILL.md"));
  const pinPath = join(bundleDir, "contract-pin.json");
  const schemaPath = join(bundleDir, "event-record-contract.schema.json");
  const refPath = join(bundleDir, "contract-reference.ts");
  if (!skill.ok) {
    return {
      ok: false,
      skill_sha256: skill.sha256,
      contract_pin_sha256: "",
      schema_sha256: "",
      reference_engine_sha256: "",
      reference_engine_version: null,
      reason: skill.reason,
    };
  }
  for (const [label, p] of [
    ["contract-pin.json", pinPath],
    ["event-record-contract.schema.json", schemaPath],
    ["contract-reference.ts", refPath],
  ] as const) {
    if (!existsSync(p)) {
      return {
        ok: false,
        skill_sha256: skill.sha256,
        contract_pin_sha256: "",
        schema_sha256: "",
        reference_engine_sha256: "",
        reference_engine_version: null,
        reason: `missing_${label}`,
      };
    }
  }
  const pinSha = sha256File(pinPath);
  const schemaSha = sha256File(schemaPath);
  const refSha = sha256File(refPath);
  if (pinSha !== CANONICAL_CONTRACT_PIN_SHA256) {
    return { ok: false, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: null, reason: "contract_pin_v1_0_1_mismatch" };
  }
  let refVersion: string | null = null;
  try {
    const pinJson = JSON.parse(readFileSync(pinPath, "utf8")) as { reference_engine_version?: string };
    refVersion = pinJson.reference_engine_version ?? null;
  } catch {
    return { ok: false, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: null, reason: "contract_pin_malformed_json" };
  }
  if (refVersion !== REFERENCE_ENGINE_VERSION) {
    return { ok: false, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: refVersion, reason: "contract_pin_v1_0_1_mismatch" };
  }
  if (schemaSha !== CANONICAL_SCHEMA_SHA256) {
    return { ok: false, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: refVersion, reason: "event_record_schema_mismatch" };
  }
  if (refSha !== CANONICAL_REFERENCE_ENGINE_SHA256) {
    return { ok: false, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: refVersion, reason: "contract_reference_v1_0_1_mismatch" };
  }
  return { ok: true, skill_sha256: skill.sha256, contract_pin_sha256: pinSha, schema_sha256: schemaSha, reference_engine_sha256: refSha, reference_engine_version: refVersion };
}

export function verifyCanonicalSkillPin(skillPath: string): SkillPinCheck {
  let buf: Buffer;
  try {
    buf = readFileSync(skillPath);
  } catch (err) {
    return {
      ok: false,
      bytes: 0,
      sha256: "",
      reason: "skill_read_failed: " + (err instanceof Error ? err.message : String(err)),
    };
  }
  const sha256 = sha256Hex(buf);
  if (buf.length !== CANONICAL_SKILL_BYTES) {
    return {
      ok: false,
      bytes: buf.length,
      sha256,
      reason: `bytes mismatch: expected ${CANONICAL_SKILL_BYTES}, got ${buf.length}`,
    };
  }
  if (sha256 !== CANONICAL_SKILL_SHA256) {
    return {
      ok: false,
      bytes: buf.length,
      sha256,
      reason: `sha256 mismatch: expected ${CANONICAL_SKILL_SHA256}, got ${sha256}`,
    };
  }
  return { ok: true, bytes: buf.length, sha256 };
}

export function isValidScope(scope: string): boolean {
  return typeof scope === "string" && SCOPE_RE.test(scope) && !scope.includes("::") && !scope.endsWith(":");
}

/** A scope somebody can mean. "unknown" is what a caller writes when it has none. */
export function isNamedScope(scope: string): boolean {
  return isValidScope(scope) && scope.toLowerCase() !== "unknown";
}

export function getScopeAcl(auth: AuthPolicy, scope: string): ReadonlySet<string> | null {
  if (!auth.available || !auth.allowedAudiencesByScope) return null;
  if (!Object.hasOwn(auth.allowedAudiencesByScope, scope)) return null;
  const acl = auth.allowedAudiencesByScope[scope];
  return acl instanceof Set ? acl : null;
}

function normScope(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.:_-]+/g, "-")
    .replace(/:{2,}/g, ":")
    .replace(/^[-:]+|[-:]+$/g, "");
}

function normComponent(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildScopeNamespacedFindingId(c: StableIdComponents): string {
  const scope = normScope(c.scope);
  const job = normComponent(c.normalized_job);
  const mech = normComponent(c.mechanism);
  const bnd = normComponent(c.boundary);
  const slug = sha256Hex(`${scope}|job=${job}|mech=${mech}|bnd=${bnd}`).slice(0, 16);
  return `${scope}::eff::${job}::${slug}`;
}

export function buildClaimKey(scope: string, suite: SuiteId, runId: string, rev: string): string {
  return `${scope}::claim::${suite}::${runId}::${rev}`;
}

export function buildContributionKey(claimKey: string, generation: string, findingId: string): string {
  return `${claimKey}::gen=${generation}::finding=${findingId}`;
}

export function formatAnalysisGeneration(
  adapterVersion: string = GSTACK_EVALS_ADAPTER_VERSION,
  skillSha: string = CANONICAL_SKILL_SHA256,
): string {
  return `${CANONICAL_SKILL_VERSION}+${skillSha.slice(0, 12)}+${adapterVersion}`;
}

/** Natural numeric-aware comparator for analysis generations (e.g. g1 < g2, adapter-1.2 < adapter-1.10). */
export function compareAnalysisGeneration(a: string, b: string): number {
  if (a === b) return 0;
  const re = /(\d+|\D+)/g;
  const pa = a.match(re) ?? [a];
  const pb = b.match(re) ?? [b];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i];
    const sb = pb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const da = BigInt(sa);
      const db = BigInt(sb);
      if (da !== db) return da < db ? -1 : 1;
    }
    return sa < sb ? -1 : 1;
  }
  return 0;
}

export function canonicalLockOrder(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A program's id as the first part of a run id. One a run id cannot hold is rewritten and gets a digest of the original, so two ids never read as one. */
export function runIdPart(id: string): string {
  if (id.length <= 100 && SAFE_ID_RE.test(id) && isKeyPart(id) && !hasPathTraversalOrUnsafePointer(id)) return id;
  return `${id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 87)}-${sha256Hex(id).slice(0, 12)}`;
}

export function hasPathTraversalOrUnsafePointer(s: string): boolean {
  if (!s || s.trim().length === 0) return true;
  if (s.includes("..") || s.startsWith("/") || s.startsWith("~") || s.includes("\\") || s.includes("\0")) {
    return true;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return true;
  return false;
}

export function containsSealedOrSecretMaterial(obj: unknown): boolean {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj);
  return SECRET_OR_SEALED_PATTERNS.some((re) => re.test(text));
}

export function detectPromptInjection(text: string): string[] {
  const hits: string[] = [];
  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(text)) hits.push(re.source);
  }
  return hits;
}

export function sanitizeUntrustedText(text: string, maxLen = 240): string {
  let out = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  for (const re of SECRET_OR_SEALED_PATTERNS) {
    out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"), "[REDACTED]");
  }
  if (out.length > maxLen) out = out.slice(0, maxLen - 3) + "...";
  return out;
}

/**
 * Blinded action-level mechanism extractor: ignores research verdict/score labels and inspects
 * only observed agent/host behavior sequences so paired verdict flips with identical actions
 * yield identical opportunity mechanism signatures.
 */
export function extractActionMechanismSignature(input: {
  scope: string;
  observed_actions: readonly string[];
  blinded_verdict_label?: string;
}): { mechanism_digest: string; normalized_actions: string[] } {
  const normalized_actions = input.observed_actions.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const mechanism_digest = sha256Hex(JSON.stringify({ scope: input.scope, normalized_actions }));
  return { mechanism_digest, normalized_actions };
}

/** Whether two records hold the same bytes, evidence included. Everything that joins, closes or refuses a record asks this. */
export const sameResult = (a: ResultDigests, b: ResultDigests): boolean =>
  a.verdict_digest === b.verdict_digest && a.evidence_digest === b.evidence_digest && a.manifest_digest === b.manifest_digest;
type ResultDigests = Pick<TriggerEnvelope, "verdict_digest" | "evidence_digest" | "manifest_digest">;

/** Claim keys join their parts with "::", so a part that holds or touches one would let two runs share a key. */
const isKeyPart = (part: unknown): boolean => typeof part === "string" && part !== "" && !part.includes("::") && !part.startsWith(":") && !part.endsWith(":");

/** The shared contract has withdrawals. This repository takes none, so none is recorded and one that an older version queued is never read. */
export const WITHDRAWAL_REFUSED = "withdrawals_refused: this store takes no withdrawals; record the corrected result and it replaces the wrong one";

/** Why no policy could ever let this record be read, or null. */
export function malformedEnvelope(env: TriggerEnvelope): string | null {
  if (env.trigger_kind === "invalidation") return WITHDRAWAL_REFUSED;
  if (env.contract_version !== CONTRACT_VERSION) return "unsupported_contract_version";
  if (env.is_discovery_output !== false) return "recursive_discovery_output_forbidden";
  if (!VALID_SUITES.has(env.suite)) return "invalid_suite";
  if (!isValidScope(env.scope)) return "invalid_scope";
  if (!isKeyPart(env.run_id) || !SAFE_ID_RE.test(env.run_id) || hasPathTraversalOrUnsafePointer(env.run_id)) return "malformed_run_id";
  if (containsSealedOrSecretMaterial(env.run_id)) return "sealed_or_secret_disclosure_blocked";
  if (!isKeyPart(env.authoritative_revision) || !REV_RE.test(env.authoritative_revision) || hasPathTraversalOrUnsafePointer(env.authoritative_revision)) return "malformed_revision";
  if (!VALID_TRIGGERS.has(env.trigger_kind)) return "invalid_trigger_kind";
  if (![env.manifest_digest, env.evidence_digest, env.verdict_digest].every((d) => typeof d === "string" && SHA256_RE.test(d))) return "invalid_digest";
  if (typeof env.producer_id !== "string" || !env.producer_id || env.producer_id.length > 64) return "unauthorized_producer";
  return [env.enqueued_at_utc, env.retention_expires_at_utc].every((t) => typeof t === "string" && ISO_UTC_RE.test(t)) ? null : "invalid_timestamp";
}

/** Whether the reader for this runner's results can take a record: skill-eval's reads only its own suite and makes all three digests from the one file. */
export function readerAccepts(runner: string | undefined, env: TriggerEnvelope): boolean {
  return runner !== "skill-eval" || (env.suite === GSTACK_EVALS_SUITE_ID && env.manifest_digest === env.verdict_digest && env.evidence_digest === env.verdict_digest);
}

export function validateTriggerEnvelope(
  env: TriggerEnvelope,
  auth: AuthPolicy,
): { ok: true } | { ok: false; reason: string } {
  if (!auth.available) return { ok: false, reason: "auth_unavailable_fail_closed" };
  const malformed = malformedEnvelope(env);
  if (malformed) return { ok: false, reason: malformed };
  if (!getScopeAcl(auth, env.scope)) return { ok: false, reason: "scope_acl_unavailable" };
  return auth.allowedProducers.has(env.producer_id) ? { ok: true } : { ok: false, reason: "unauthorized_producer" };
}

export function validateFindingContribution(c: FindingContribution): { ok: true } | { ok: false; reason: string } {
  if (!isValidScope(c.scope)) return { ok: false, reason: "invalid_scope" };
  if (!VALID_SUITES.has(c.suite)) return { ok: false, reason: "invalid_suite" };
  if (!VALID_KINDS.has(c.kind)) return { ok: false, reason: "invalid_finding_kind" };
  if (!VALID_STATUSES.has(c.status)) return { ok: false, reason: "invalid_finding_status" };
  if (!c.canonical_finding_id.startsWith(`${c.scope}::`)) {
    return { ok: false, reason: "cross_scope_merge_forbidden" };
  }
  if (c.stable_id_components.scope !== c.scope) {
    return { ok: false, reason: "stable_id_scope_mismatch" };
  }
  const expectedId = buildScopeNamespacedFindingId(c.stable_id_components);
  if (c.canonical_finding_id !== expectedId) {
    return { ok: false, reason: "canonical_finding_id_mismatch" };
  }
  if (!c.sealed_redaction_checked || containsSealedOrSecretMaterial(c)) {
    return { ok: false, reason: "sealed_or_secret_disclosure_blocked" };
  }
  if (c.affected_pins.length === 0 || c.safe_source_pointers.length === 0 || c.audience_scopes.length === 0) {
    return { ok: false, reason: "missing_required_array_entries" };
  }
  if (c.safe_source_pointers.some(hasPathTraversalOrUnsafePointer)) {
    return { ok: false, reason: "unsafe_source_pointer" };
  }
  if (
    !Number.isInteger(c.counts.eligible_trials) ||
    c.counts.eligible_trials < 0 ||
    !Number.isInteger(c.counts.inspected_traces) ||
    c.counts.inspected_traces < 0 ||
    !Number.isInteger(c.counts.missing_evidence) ||
    c.counts.missing_evidence < 0
  ) {
    return { ok: false, reason: "invalid_counts" };
  }
  if (c.kind === "opportunity" && (!c.synthetic_disproof || !c.synthetic_disproof.trim())) {
    return { ok: false, reason: "opportunity_missing_synthetic_disproof" };
  }
  if (c.kind === "defect" && (!c.red_green_regression || !c.red_green_regression.trim())) {
    return { ok: false, reason: "defect_missing_red_green_regression" };
  }
  return { ok: true };
}

export function validateRunDiscoveryRecord(rec: RunDiscoveryRecord): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (rec.contract_version !== CONTRACT_VERSION) errors.push("contract_version must be 1.0.0");
  if (!VALID_SUITES.has(rec.suite)) errors.push("invalid suite");
  if (!SCOPE_RE.test(rec.scope)) errors.push("invalid scope");
  if (!SAFE_ID_RE.test(rec.run_id)) errors.push("invalid run_id");
  if (!REV_RE.test(rec.authoritative_revision)) errors.push("invalid authoritative_revision");
  if (!SHA256_RE.test(rec.skill_sha256)) errors.push("invalid skill_sha256");
  if (rec.skill_sha256 !== CANONICAL_SKILL_SHA256) errors.push("skill_sha256 does not match canonical pin");
  if (!SHA256_RE.test(rec.verdict_digest_before) || !SHA256_RE.test(rec.verdict_digest_after)) {
    errors.push("invalid verdict digest");
  }
  if (rec.verdict_digest_before !== rec.verdict_digest_after || rec.verdict_unchanged !== true) {
    errors.push("verdict must remain unchanged");
  }
  if (!VALID_COVERAGE_STATUSES.has(rec.coverage.status)) errors.push("invalid coverage.status");
  if (containsSealedOrSecretMaterial(rec)) errors.push("sealed or secret material detected");
  for (const f of rec.findings) {
    const res = validateFindingContribution(f);
    if (!res.ok) errors.push(`finding ${f.canonical_finding_id}: ${res.reason}`);
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
