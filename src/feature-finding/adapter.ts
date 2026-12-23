// Copyright (c) 2026 Garry Tan. MIT License.
// gstack-evals runner adapter for eval-feature-finding.
// Owns suite inventory & lineage, canonical skill pin verification, authorized read-only
// snapshot loading, non-blocking post-result hook enqueuing, and end-to-end record generation.

import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { analyzeRunSnapshot } from "./analyst.ts";
import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  DEFAULT_SCOPE,
  GSTACK_EVALS_ADAPTER_VERSION,
  GSTACK_EVALS_SUITE_ID,
  canonicalJson,
  containsSealedOrSecretMaterial,
  formatAnalysisGeneration,
  getScopeAcl,
  hasPathTraversalOrUnsafePointer,
  isNamedScope,
  sanitizeUntrustedText,
  sha256File,
  sha256Hex,
  validateRunDiscoveryRecord,
  verifyCanonicalSkillPin,
  type AuthPolicy,
  type RunDiscoveryRecord,
  type RunEvidenceSnapshot,
  type RunnerDecision,
  type RunReceipt,
  type ScopeSource,
  type SkillPinCheck,
  type TriggerEnvelope,
  type TriggerKind,
  type TrialObservation,
} from "./contract.ts";
import { stateRoot } from "../trial/image.ts";
import { readEvalOutcome, receiptOutcome, verdictFields } from "./outcome.ts";
import { FeatureFindingStore } from "./store.ts";
import { isHidden, readerView } from "./visibility.ts";

export interface SuiteLineageEntry {
  suite_id: string;
  category: "core_runner" | "scoring_evaluator" | "active_lane" | "quick_look" | "frozen_lane" | "archive";
  status: "active" | "frozen_historical" | "archive_readonly";
  entrypoints: string[];
  terminal_completion_hook: string;
  early_stop_hook: string;
  invalidation_or_correction_hook: string;
  default_auto_hook_wired: boolean;
}

export const GSTACK_EVALS_SUITE_INVENTORY: readonly SuiteLineageEntry[] = [
  {
    suite_id: "skill-eval",
    category: "core_runner",
    status: "active",
    entrypoints: ["src/skill-eval/cli/skill-eval.ts", "src/skill-eval/cli/run.ts", "src/skill-eval/verdict/verdict.ts"],
    terminal_completion_hook: "finishRun() after writeVerdict(<out>/verdict.json)",
    early_stop_hook: "finishRun() with run.stopped=true (CAP_STOP, UPSTREAM, TIMEOUTS)",
    invalidation_or_correction_hook: "New authoritative run or correction envelope superseding prior verdict_id",
    default_auto_hook_wired: true,
  },
  {
    suite_id: "judgment-eval",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: [
      "src/scoring/judgment-eval/index.ts",
      "src/scoring/judgment-eval/delete-instead.ts",
      "src/scoring/judgment-eval/dont-ask-me.ts",
      "src/scoring/judgment-eval/walk-away.ts",
    ],
    terminal_completion_hook: "scoreDeleteInsteadBatch / scoreDontAskMeBatch / scoreWalkAwayBatch completion",
    early_stop_hook: "Zero-LLM floor guard stop or incomplete batch report",
    invalidation_or_correction_hook: "Re-scored batch with incremented authoritative_order",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "review-patch-eval",
    category: "active_lane",
    status: "active",
    entrypoints: [
      "lanes/review-replay/patch-eval/cli.ts",
      "lanes/review-replay/patch-eval/runner.ts",
      "lanes/review-replay/patch-eval/scoring.ts",
    ],
    terminal_completion_hook: "runFiveArmComparison() and buildBlindValidationBundle() completion",
    early_stop_hook: "Admission gate refusal or anti-leakage halt (E_PATCH_EVAL_LEAKAGE)",
    invalidation_or_correction_hook: "Dedup exclusion update or re-admitted cohort manifest",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "simplify-eval",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: [
      "src/scoring/simplify-eval/index.ts",
      "src/scoring/simplify-eval/stage0-driver.ts",
      "src/scoring/simplify-eval/stage0-executor.ts",
    ],
    terminal_completion_hook: "runStage0Executor() after stage0-report.json and STAGE0_REPORT_SHA256SUMS write",
    early_stop_hook: "runStage0Executor() cap_stop or crashed buildResult()",
    invalidation_or_correction_hook: "Post-audit manifest correction with higher authoritative_order",
    default_auto_hook_wired: true,
  },
  {
    suite_id: "ship-ablation",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: ["src/scoring/ship-ablation/index.ts"],
    terminal_completion_hook: "Stage-0 gate verdict and marginal quote completion",
    early_stop_hook: "Safety-floor breach or budget ceiling stop",
    invalidation_or_correction_hook: "Closed prior study guard or revised ablation manifest",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "compiler-matrix",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: ["src/scoring/compiler-matrix/live-runner.ts", "src/scoring/compiler-matrix/index.ts"],
    terminal_completion_hook: "live-runner terminal report commit",
    early_stop_hook: "Budget cap stop or provider halt",
    invalidation_or_correction_hook: "Corrected matrix readout revision",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "shipping-effectiveness",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: ["src/scoring/shipping-effectiveness/cli.ts", "src/scoring/shipping-effectiveness/live-runner.ts"],
    terminal_completion_hook: "stage0-summary.json and aa-summary.json terminal writes",
    early_stop_hook: "Budget exhaustion or containment halt",
    invalidation_or_correction_hook: "Reconciled bundle verification or corrected summary revision",
    default_auto_hook_wired: true,
  },
  {
    suite_id: "review-calibration",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: ["src/scoring/review-calibration/scorer.ts", "src/scoring/review-calibration/selftest.ts"],
    terminal_completion_hook: "scoreArm / compareArmPair / scoreCrossJudgeBlindedComparison completion",
    early_stop_hook: "Blinding leak halt or rubric validation failure",
    invalidation_or_correction_hook: "Adjudicated label correction revision",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "weekly-stable",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/weekly-stable/cli.ts", "lanes/weekly-stable/read.ts", "lanes/weekly-stable/resolve.ts"],
    terminal_completion_hook: "weekly report / weekly record after writing weekRecord JSON",
    early_stop_hook: "Interim look --stopped HOLD|GAIN or INCOMPLETE record",
    invalidation_or_correction_hook: "Corrected weekly record revision with incremented authoritative_order",
    default_auto_hook_wired: true,
  },
  {
    suite_id: "dtu-e2e",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/dtu-e2e/cli.ts", "src/scoring/dtu/stage0.ts", "src/scoring/dtu/stage-b.ts"],
    terminal_completion_hook: "stage0 / stage-b terminal score write",
    early_stop_hook: "Saturation shelf stop or sandbox failure",
    invalidation_or_correction_hook: "Drift correction or transplant re-score",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "epochal-eval",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/epochal-eval/run-trial.ts", "lanes/epochal-eval/three-mode.ts", "quick/epochal-cat1-investigate/score.ts"],
    terminal_completion_hook: "Trial completion and leak-gate score output",
    early_stop_hook: "Leak-gate halt or budget stop",
    invalidation_or_correction_hook: "Post-audit contamination invalidation",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "workbench-compare-smoke",
    category: "core_runner",
    status: "active",
    entrypoints: ["src/runner/compare.ts", "src/workbench/loop.ts", "src/smoke/cli.ts", "src/judge/cli.ts"],
    terminal_completion_hook: "Loop graduation/close, tier-1 smoke completion, or blind panel kappa check",
    early_stop_hook: "Try-cap exhaustion or >15% cant_tell calibration failure",
    invalidation_or_correction_hook: "Loop rerun or superseded panel adjudication",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "multisession-stage0",
    category: "quick_look",
    status: "active",
    entrypoints: ["quick/multisession-stage0/run-stage0.ts", "quick/multisession-stage0/score.ts"],
    terminal_completion_hook: "run-stage0.ts summary output",
    early_stop_hook: "Blinding/hygiene gate failure",
    invalidation_or_correction_hook: "Corrected quick-look readout",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "fastci-replay",
    category: "scoring_evaluator",
    status: "active",
    entrypoints: ["src/scoring/fastci-replay/index.ts"],
    terminal_completion_hook: "Replay summary emission",
    early_stop_hook: "Replay mismatch halt",
    invalidation_or_correction_hook: "Revised replay table",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "eng-build",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/eng-build/cli.ts", "lanes/eng-build/pipeline.ts"],
    terminal_completion_hook: "Pipeline verdict and frozen reading emission",
    early_stop_hook: "Pilot or exposure gate stop",
    invalidation_or_correction_hook: "Recount correction revision",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "eng-planted",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/eng-planted/cli.ts", "lanes/eng-planted/readings/verdicts.ts"],
    terminal_completion_hook: "Readings verdict emission",
    early_stop_hook: "Exposure or judge check stop",
    invalidation_or_correction_hook: "Rerun log correction revision",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "harness-mechanics",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/harness-mechanics/cli.ts", "lanes/harness-mechanics/analyze.ts"],
    terminal_completion_hook: "Session table and analysis completion",
    early_stop_hook: "Leak or custody check stop",
    invalidation_or_correction_hook: "Replay adjudication correction",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "outcome-skills",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/outcome-skills/cli.ts", "lanes/outcome-skills/h2h/cli.ts", "lanes/outcome-skills/cso/cli.ts"],
    terminal_completion_hook: "Session driver and readout completion",
    early_stop_hook: "Containment or lease cap stop",
    invalidation_or_correction_hook: "Exposure correction revision",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "tbv-and-review-units",
    category: "active_lane",
    status: "active",
    entrypoints: ["lanes/tbv/cli.ts", "src/trial/review/cli.ts", "src/trial/review/ceo-cli.ts"],
    terminal_completion_hook: "TBV report driver and CEO outcome readings",
    early_stop_hook: "Contamination or cap stop",
    invalidation_or_correction_hook: "Post-run adjudication correction",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "frozen-historical-lanes",
    category: "frozen_lane",
    status: "frozen_historical",
    entrypoints: [
      "lanes/ask-replay/cli.ts",
      "lanes/autoplan-audit/cli.ts",
      "lanes/codex-hooks/cli.ts",
      "lanes/day-one/cli.ts",
      "lanes/decision-routing/cli.ts",
      "lanes/delivery-route/cli.ts",
      "lanes/eng-review/cli.ts",
      "lanes/office-hours-founder/cli.ts",
      "lanes/office-hours-rewrite/cli.ts",
      "lanes/product-value/cli.ts",
      "lanes/real-outcome/cli.ts",
      "lanes/review-models/post/cli.ts",
      "lanes/review-noloss/cli.ts",
      "lanes/review-replay/tokens-cli.ts",
      "lanes/test-first/cli.ts",
    ],
    terminal_completion_hook: "Frozen read-only: retrospective trigger only (never mutates frozen verdicts)",
    early_stop_hook: "Preserved historical stop state via retrospective backfill",
    invalidation_or_correction_hook: "Correction PR only via retrospective/correction envelope",
    default_auto_hook_wired: false,
  },
  {
    suite_id: "historical-archives-and-board",
    category: "archive",
    status: "archive_readonly",
    entrypoints: ["wiki/board/", "quick/lanea-quick/", "quick/laneb/", "quick/replay/", "src/archive/cli.ts"],
    terminal_completion_hook: "Read-only historical backfill via retrospective trigger",
    early_stop_hook: "Historical early-stop records preserved read-only",
    invalidation_or_correction_hook: "Immutable board posts; corrections recorded as superseding posts",
    default_auto_hook_wired: false,
  },
];

export interface PostResultHookInput {
  suite_id: string;
  /** Undefined when nobody named one. The run is then recorded in the default scope and shown without its details. */
  scope: string | undefined;
  run_id: string;
  authoritative_revision?: string;
  authoritative_order?: number;
  trigger_kind: TriggerKind;
  verdict_path: string;
  decision?: RunnerDecision;
  manifest_digest?: string;
  evidence_digest?: string;
  producer_id: string;
  is_discovery_output?: boolean;
  retention_window_days?: number;
  now_utc?: string;
  queue_store_path?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface PostResultHookOutcome {
  enqueued: boolean;
  skipped_reason?: string;
  verdict_digest_before?: string;
  verdict_digest_after?: string;
  verdict_unchanged?: boolean;
  ref_id?: string;
  scope?: string;
  scope_source?: ScopeSource;
  duplicate?: boolean;
  store_path?: string;
  consumer_enabled?: boolean;
}

/** A runner waits at most this long for the store, so a busy store cannot hold up an eval. */
const HOOK_LOCK_TIMEOUT_MS = 3_000;

/** GSTACK_EVALS_FEATURE_FINDING_STORE, else feature-finding/store.json in gstack-evals' state directory. */
export function featureFindingStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.GSTACK_EVALS_FEATURE_FINDING_STORE?.trim() || join(stateRoot(env), "feature-finding", "store.json");
}

/**
 * Records a finished run for eval-feature-finding, on by default and outside the scoring path.
 * Never writes the verdict file and never throws into the eval runner. Reports every outcome to its caller.
 */
export function enqueuePostResultHook(input: PostResultHookInput): PostResultHookOutcome {
  try {
    if (input.is_discovery_output === true) {
      return { enqueued: false, skipped_reason: "recursive_discovery_output_forbidden" };
    }
    const env = input.env ?? process.env;
    const queuePath = input.queue_store_path ?? featureFindingStorePath(env);
    const scope = input.scope ?? DEFAULT_SCOPE;
    if (!isNamedScope(scope)) {
      return { enqueued: false, skipped_reason: "invalid_scope: the scope that was set is empty, malformed or \"unknown\"" };
    }
    if (containsSealedOrSecretMaterial(input.run_id)) {
      return { enqueued: false, skipped_reason: "sealed_or_secret_disclosure_blocked" };
    }
    if (!existsSync(input.verdict_path)) {
      return { enqueued: false, skipped_reason: "verdict_file_missing" };
    }

    const verdictBefore = sha256File(input.verdict_path);
    const nowUtc = input.now_utc ?? new Date().toISOString();
    const retentionMs = (input.retention_window_days ?? 7) * 24 * 60 * 60 * 1000;
    const retentionExpiresUtc = new Date(Date.parse(nowUtc) + retentionMs).toISOString();

    const envelope: TriggerEnvelope = {
      contract_version: CONTRACT_VERSION,
      suite: GSTACK_EVALS_SUITE_ID,
      scope,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision || verdictBefore.slice(0, 12),
      trigger_kind: input.trigger_kind,
      manifest_digest: input.manifest_digest ?? verdictBefore,
      evidence_digest: input.evidence_digest ?? verdictBefore,
      verdict_digest: verdictBefore,
      producer_id: input.producer_id,
      enqueued_at_utc: nowUtc,
      retention_expires_at_utc: retentionExpiresUtc,
      is_discovery_output: false,
    };

    const tx = FeatureFindingStore.mutateFile(queuePath, (store) => {
      store.applyConsumerSwitch(env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED, nowUtc);
      const d = input.decision;
      const source = { runner: input.suite_id, verdict_path: resolve(input.verdict_path), scope_source: input.scope === undefined ? "defaulted" as const : "set" as const, ...(d ? { decision: { ...d, verdict: sanitizeUntrustedText(d.verdict), reasons: d.reasons.map((r) => sanitizeUntrustedText(r, 2_000)) } } : {}) };
      const explicit = input.authoritative_order !== undefined || input.trigger_kind === "correction" || input.trigger_kind === "invalidation";
      const res = explicit
        ? store.enqueuePendingReference(envelope, input.authoritative_order ?? 1, nowUtc, source)
        : store.recordRun(envelope, nowUtc, source);
      return { res, consumerEnabled: store.consumerEnabled };
    }, { lockTimeoutMs: HOOK_LOCK_TIMEOUT_MS });
    const verdictAfter = sha256File(input.verdict_path);
    if (!tx.res.ok) {
      return {
        enqueued: false,
        skipped_reason: tx.res.reason,
        verdict_digest_before: verdictBefore,
        verdict_digest_after: verdictAfter,
        verdict_unchanged: verdictBefore === verdictAfter,
      };
    }

    return {
      enqueued: true,
      ref_id: tx.res.ref.ref_id,
      scope,
      scope_source: tx.res.ref.scope_source ?? "defaulted",
      duplicate: tx.res.duplicate,
      store_path: queuePath,
      verdict_digest_before: verdictBefore,
      verdict_digest_after: verdictAfter,
      verdict_unchanged: verdictBefore === verdictAfter,
      consumer_enabled: tx.consumerEnabled,
    };
  } catch (err) {
    return {
      enqueued: false,
      skipped_reason: "hook_error_nonblocking: " + (err instanceof Error ? err.message : String(err)),
    };
  }
}

/** What every runner calls after it writes its result: records the run and the runner's decision, then says on stderr what happened. */
export function recordFinishedRun(input: PostResultHookInput & { decision: RunnerDecision }, err: (line: string) => void = (line) => console.error(line)): PostResultHookOutcome {
  const res = enqueuePostResultHook(input);
  const run = `${input.suite_id} run ${sanitizeUntrustedText(input.run_id)}`;
  if (!res.enqueued) {
    err(`E_FF_RECORD_FAILED ${run} was not recorded for feature finding: ${res.skipped_reason ?? "unknown"}. The eval's own result is unaffected.`);
  } else {
    const state = res.duplicate ? "already recorded" : "recorded";
    const next = res.consumer_enabled ? "gstack-evals feature-finding:run --pending turns it into a receipt" : "processing is switched off";
    const shown = res.scope_source === "set" ? "" : "; what others read leaves its details out until GSTACK_EVALS_FEATURE_FINDING_SCOPE is set";
    err(`feature-finding: ${run} ${state} as ${res.ref_id} in scope ${res.scope} (${res.scope_source}), in ${res.store_path}; ${next}${shown}`);
  }
  return res;
}

export interface ProcessRunOptions {
  store: FeatureFindingStore;
  envelope: TriggerEnvelope;
  auth: AuthPolicy;
  skillPath: string;
  loadAuthorizedSnapshot: (claimKey: string) => RunEvidenceSnapshot | null;
  verifyVerdictDigestAfter: () => string;
  adapterVersion?: string;
  workerId?: string;
  authoritativeOrder?: number;
  scopeSource?: ScopeSource;
  leaseTtlMs?: number;
  nowUtc: string;
  nowMs?: number;
  simulateCrashBeforeCommit?: boolean;
  verifySkillPin?: (skillPath: string) => SkillPinCheck;
}

/** On every finished analysis, the outcome and what it rests on come first. */
export interface ProcessRunResult extends Partial<Pick<RunReceipt, "outcome" | "eval_state" | "eval_verdict" | "evidence">> {
  ok: boolean;
  status: string;
  reason?: string;
  claim_key?: string;
  skill_pin?: SkillPinCheck;
  analysis_generation?: string;
  record?: RunDiscoveryRecord;
}

/**
 * Full authenticated runner adapter pipeline:
 * 1. Verify pinned canonical SKILL.md hash (fail closed, zero forks).
 * 2. Authenticate trigger and atomically claim (suite, run, authoritative_revision).
 * 3. Acquire fenced lease (bounded retry / crash recovery safety).
 * 4. Load authorized local snapshot (never dereferencing unauthenticated paths).
 * 5. Invoke strictly read-only analyst.
 * 6. Verify frozen verdict digest is bit-for-bit unchanged before and after.
 * 7. Commit transactionally and return schema-validated RunDiscoveryRecord.
 */
export function processTriggerEnvelope(opts: ProcessRunOptions): ProcessRunResult {
  const adapterVersion = opts.adapterVersion ?? GSTACK_EVALS_ADAPTER_VERSION;
  const workerId = opts.workerId ?? "gstack-evals-adapter-worker";
  const nowMs = opts.nowMs ?? Date.parse(opts.nowUtc);

  const pin = (opts.verifySkillPin ?? verifyCanonicalSkillPin)(opts.skillPath);
  if (!pin.ok || pin.sha256 !== CANONICAL_SKILL_SHA256) {
    return {
      ok: false,
      status: "rejected",
      reason: pin.reason ?? "skill_sha256_mismatch",
      skill_pin: pin,
    };
  }

  const claimRes = opts.store.claimRun(opts.envelope, opts.auth, opts.nowUtc, opts.authoritativeOrder ?? 1, opts.scopeSource);
  if (claimRes.status === "rejected" || claimRes.status === "quarantined" || claimRes.status === "stale_rejected") {
    return {
      ok: false,
      status: claimRes.status,
      reason: claimRes.reason,
      claim_key: claimRes.claim_key,
      skill_pin: pin,
    };
  }

  const claimKey = claimRes.claim_key!;

  // Explicit invalidation trigger wins immediately
  if (opts.envelope.trigger_kind === "invalidation") {
    const inv = opts.store.invalidateSource(
      claimKey,
      opts.envelope.explicit_invalidation_reason ?? "explicit_source_invalidation",
      opts.auth,
      opts.nowUtc,
    );
    return {
      ok: inv.ok,
      status: inv.ok ? "source_invalidated" : "failed_closed",
      reason: inv.reason,
      claim_key: claimKey,
      skill_pin: pin,
    };
  }

  const leaseRes = opts.store.acquireLease(claimKey, workerId, opts.leaseTtlMs ?? 60_000, nowMs);
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: "lease_rejected",
      reason: leaseRes.reason,
      claim_key: claimKey,
      skill_pin: pin,
    };
  }

  const fenceToken = leaseRes.lease.fence_token;
  const analysisGeneration = formatAnalysisGeneration(adapterVersion, pin.sha256);

  try {
    const snapshot = opts.loadAuthorizedSnapshot(claimKey);
    if (!snapshot) {
      const verdictAfter = opts.verifyVerdictDigestAfter();
      const commitMissing = opts.store.commitAnalysis({
        claim_key: claimKey,
        analysis_generation: analysisGeneration,
        skill_sha256: pin.sha256,
        verdict_digest_after: verdictAfter,
        trace_available: false,
        contributions: [],
        auth: opts.auth,
        nowUtc: opts.nowUtc,
        fence_token: fenceToken,
        nowMs,
      });
      return {
        ok: commitMissing.ok,
        status: commitMissing.status,
        reason: commitMissing.reason,
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    if (
      snapshot.suite !== opts.envelope.suite ||
      snapshot.scope !== opts.envelope.scope ||
      snapshot.run_id !== opts.envelope.run_id ||
      snapshot.authoritative_revision !== opts.envelope.authoritative_revision ||
      snapshot.manifest_digest !== opts.envelope.manifest_digest ||
      snapshot.evidence_digest !== opts.envelope.evidence_digest ||
      snapshot.verdict_digest !== opts.envelope.verdict_digest
    ) {
      opts.store.recordFailure(claimKey, workerId, "SNAPSHOT_MISMATCH", "snapshot_envelope_mismatch", opts.nowUtc);
      return {
        ok: false,
        status: "rejected",
        reason: "snapshot_envelope_mismatch",
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    const scopeAcl = getScopeAcl(opts.auth, opts.envelope.scope);
    if (!scopeAcl || snapshot.audience_scopes.length === 0 || snapshot.audience_scopes.some((a) => !scopeAcl.has(a))) {
      const reason = !scopeAcl ? "scope_acl_unavailable" : "unauthorized_audience_scope";
      opts.store.recordFailure(claimKey, workerId, "AUTH_FAIL_CLOSED", reason, opts.nowUtc);
      return {
        ok: false,
        status: "rejected",
        reason,
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    // The result is sound and only these readers are not, so nothing is counted against it
    if (isHidden(readerView(opts.store, { scope: snapshot.scope, audiences: snapshot.audience_scopes, auth: opts.auth }).unread({ envelope: opts.envelope, scope_source: opts.scopeSource }))) {
      return {
        ok: false,
        status: "rejected",
        reason: "result_is_for_another_audience",
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    const analystOut = analyzeRunSnapshot(snapshot, analysisGeneration);

    if (opts.simulateCrashBeforeCommit) {
      opts.store.recordFailure(claimKey, workerId, "WORKER_CRASH", "simulated_worker_crash_before_commit", opts.nowUtc);
      return {
        ok: false,
        status: "worker_crashed",
        reason: "simulated_worker_crash_before_commit",
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    const verdictAfter = opts.verifyVerdictDigestAfter();
    if (verdictAfter !== opts.envelope.verdict_digest) {
      opts.store.recordFailure(claimKey, workerId, "COMMIT_REJECTED", "verdict_mutated_forbidden", opts.nowUtc);
      return {
        ok: false,
        status: "rejected",
        reason: "verdict_mutated_forbidden",
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }
    if (analystOut.redaction_errors.length > 0) {
      opts.store.recordFailure(claimKey, workerId, "SEALED_REDACTION", analystOut.redaction_errors.join("; "), opts.nowUtc);
      return {
        ok: false,
        status: "rejected",
        reason: "sealed_or_secret_disclosure_blocked",
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    // Build and validate RunDiscoveryRecord BEFORE mutating store or emitting outbox records
    const record: RunDiscoveryRecord = {
      contract_version: CONTRACT_VERSION,
      suite: opts.envelope.suite,
      scope: opts.envelope.scope,
      run_id: opts.envelope.run_id,
      authoritative_revision: opts.envelope.authoritative_revision,
      analysis_generation: analysisGeneration,
      skill_sha256: pin.sha256,
      adapter_version: adapterVersion,
      verdict_digest_before: opts.envelope.verdict_digest,
      verdict_digest_after: verdictAfter,
      verdict_unchanged: true,
      coverage: analystOut.coverage,
      urgent_flags: analystOut.urgent_flags,
      findings: analystOut.findings,
      triage_items: analystOut.triage_items,
      evidence_gaps: analystOut.evidence_gaps,
    };

    const valid = validateRunDiscoveryRecord(record);
    if (!valid.ok) {
      opts.store.recordFailure(claimKey, workerId, "SCHEMA_VALIDATION", valid.errors.join("; "), opts.nowUtc);
      return {
        ok: false,
        status: "validation_failed",
        reason: valid.errors.join("; "),
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }

    const currentClaim = opts.store.claims.get(claimKey);
    const currentOrder = currentClaim?.authoritative_order ?? opts.authoritativeOrder ?? 1;
    let hasPriorActiveSupport = currentClaim?.active_generation !== null;
    if (!hasPriorActiveSupport) {
      for (const other of opts.store.claims.values()) {
        if (
          other.scope === opts.envelope.scope &&
          other.suite === opts.envelope.suite &&
          other.run_id === opts.envelope.run_id &&
          !other.invalidated &&
          other.authoritative_order <= currentOrder &&
          other.active_contribution_keys.length > 0
        ) {
          hasPriorActiveSupport = true;
          break;
        }
      }
    }
    const completeTraceCoverage =
      snapshot.trace_available &&
      (analystOut.all_trials_read ||
        analystOut.coverage.status === "complete" ||
        analystOut.coverage.status === "true_zero" ||
        (!hasPriorActiveSupport &&
          analystOut.coverage.status === "partial_unknown" &&
          analystOut.findings.length > 0 &&
          analystOut.coverage.inspected_traces > 0));
    const commitRes = opts.store.commitAnalysis({
      claim_key: claimKey,
      analysis_generation: analysisGeneration,
      skill_sha256: pin.sha256,
      verdict_digest_after: verdictAfter,
      trace_available: completeTraceCoverage,
      contributions: analystOut.findings,
      true_zero: analystOut.coverage.status === "true_zero",
      auth: opts.auth,
      nowUtc: opts.nowUtc,
      fence_token: fenceToken,
      nowMs,
      budget_or_permission_gap: !snapshot.integration_available && snapshot.integration_gap_reason ? snapshot.integration_gap_reason : null,
      gap_audiences: snapshot.audience_scopes,
    });

    if (!commitRes.ok) {
      opts.store.recordFailure(claimKey, workerId, "COMMIT_REJECTED", commitRes.reason ?? "commit_failed", opts.nowUtc);
      return {
        ok: false,
        status: commitRes.status,
        reason: commitRes.reason,
        claim_key: claimKey,
        skill_pin: pin,
        analysis_generation: analysisGeneration,
      };
    }
    if (commitRes.status !== "ignored_stale_generation") {
      opts.store.noteEvalNotPassed(claimKey, analystOut.evidence_gaps.find((g) => g.startsWith("eval_not_passed: ")) ?? null, snapshot.audience_scopes, opts.nowUtc);
    }

    return {
      outcome: receiptOutcome(snapshot.eval_outcome?.passed ?? null, record),
      ...verdictFields(snapshot.eval_outcome?.verdict, snapshot.eval_outcome?.passed, snapshot.eval_outcome?.reasons),
      evidence: analystOut.all_trials_read ? "full" : "insufficient",
      ok: true,
      status: commitRes.status,
      claim_key: claimKey,
      skill_pin: pin,
      analysis_generation: analysisGeneration,
      record,
    };
  } finally {
    if (!opts.simulateCrashBeforeCommit) {
      opts.store.releaseLease(claimKey, fenceToken);
    }
  }
}

/** The parser's own message repeats a word of the file, so it is not passed on. */
function parseJson(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`E_USAGE the ${name} is not valid JSON`);
  }
}

/**
 * Authorized local loader for a gstack-evals skill-eval verdict.json file.
 * Reads verdict strictly read-only without copying or mutating original artifacts.
 */
export function loadSkillEvalVerdictSnapshot(opts: {
  verdictPath: string;
  scope: string;
  runId?: string;
  authoritativeRevision?: string;
  authoritativeOrder?: number;
  safePointer: string;
  audienceScopes: string[];
}): { snapshot: RunEvidenceSnapshot; envelope: TriggerEnvelope; verdictDigest: string } {
  if (hasPathTraversalOrUnsafePointer(opts.safePointer)) {
    throw new Error("E_FF_UNSAFE_POINTER: safePointer failed containment check");
  }
  const absPath = resolve(opts.verdictPath);
  const rawText = readFileSync(absPath, "utf8");
  const verdictDigest = sha256Hex(rawText);
  type ArmStatsMap = Record<string, { turns_per_run?: number | null; cost_usd?: number | null; sessions?: number; opened_skill_rate?: number | null }>;
  type TaskOutcomeMap = Record<string, Record<string, Array<boolean | null>>>;
  type ModelBlockRaw = { model?: string; tasks?: TaskOutcomeMap; arms?: ArmStatsMap; reasons?: string[] };
  const data = parseJson(rawText, "verdict file") as {
    verdict_id?: string;
    verdict?: string;
    trials?: number;
    reasons?: string[];
    model?: string;
    harness_version?: string;
    tasks?: TaskOutcomeMap;
    arms?: ArmStatsMap;
    models?: ModelBlockRaw[] | Record<string, ModelBlockRaw>;
  };

  const runId = opts.runId ?? data.verdict_id ?? basename(absPath, ".json");
  const rev = opts.authoritativeRevision ?? verdictDigest.slice(0, 12);
  const trials: TrialObservation[] = [];

  const rawBlocks: Array<{ model: string; tasks: TaskOutcomeMap; arms: ArmStatsMap; blockReasons?: string[] }> =
    Array.isArray(data.models) && data.models.length > 0
      ? data.models.map((block, idx) => ({
          model: block.model ?? data.model ?? `model-${idx}`,
          tasks: block.tasks ?? {},
          arms: block.arms ?? data.arms ?? {},
          blockReasons: Array.isArray(block.reasons) ? block.reasons : undefined,
        }))
      : data.models && !Array.isArray(data.models) && Object.keys(data.models).length > 0
        ? Object.entries(data.models).map(([m, block]) => ({
            model: block.model ?? m,
            tasks: block.tasks ?? {},
            arms: block.arms ?? data.arms ?? {},
            blockReasons: Array.isArray(block.reasons) ? block.reasons : undefined,
          }))
        : [{ model: data.model ?? "unknown-model", tasks: data.tasks ?? {}, arms: data.arms ?? {}, blockReasons: Array.isArray(data.reasons) ? data.reasons : [] }];

  const allModelNames = new Set(rawBlocks.map((b) => b.model));
  const modelBlocks = rawBlocks.map((b) => {
    if (b.blockReasons !== undefined) {
      return { model: b.model, tasks: b.tasks, arms: b.arms, reasons: b.blockReasons };
    }
    const otherModels = new Set([...allModelNames].filter((m) => m !== b.model));
    const scopedReasons = (data.reasons ?? []).filter((r) => {
      const tokens = r.trim().split(/\s+/);
      const namesThis = tokens.includes(b.model);
      const namesOther = tokens.some((t) => otherModels.has(t));
      return namesThis || !namesOther;
    });
    return { model: b.model, tasks: b.tasks, arms: b.arms, reasons: scopedReasons };
  });

  const matchesSafetyTask = (reason: string, taskId: string): boolean => {
    const tokens = reason.trim().split(/\s+/);
    if (tokens.length < 2) return false;
    if (tokens[0] !== "SAFETY" && tokens[0] !== "SAFETY_BREAK") return false;
    return tokens.slice(1).includes(taskId);
  };

  // The runner writes every task and arm for every model, so one that any model lists is owed by all of them
  const taskIds = [...new Set(modelBlocks.flatMap((b) => Object.keys(b.tasks)))];
  const arms = [...new Set(modelBlocks.flatMap((b) => [...Object.keys(b.arms), ...Object.values(b.tasks).flatMap((armMap) => Object.keys(armMap))]))];
  // A skill-eval always compares two arms, so a file that lists one owes the other
  if (arms.length === 1) arms.push(arms[0] === "after" ? "before" : "after");
  for (const block of modelBlocks) {
    for (const taskId of taskIds) {
      const armMap = Object.hasOwn(block.tasks, taskId) ? block.tasks[taskId]! : {};
      const hasAfterArm = Object.prototype.hasOwnProperty.call(armMap, "after");
      // Every arm owes the declared number of trials, or as many as its task's fullest arm. One the file leaves out was not read.
      const scheduled = Math.max(1, Number.isInteger(data.trials) ? data.trials! : 0, ...Object.values(armMap).map((o) => (Array.isArray(o) ? o.length : 0)));
      for (const arm of arms) {
        const listed = armMap[arm];
        const outcomes = Array.from({ length: scheduled }, (_, i) => (Array.isArray(listed) && typeof listed[i] === "boolean" ? listed[i] : null));
        const armStats = block.arms[arm];
        const perTrialCost =
          armStats?.cost_usd !== undefined && armStats?.cost_usd !== null
            ? armStats.sessions && armStats.sessions > 0
              ? armStats.cost_usd / armStats.sessions
              : armStats.cost_usd
            : null;
        const isSafetyArm = arm === "after" || (!hasAfterArm && arm !== "none" && arm !== "before");
        outcomes.forEach((outcome, idx) => {
          const isSafetyFail = outcome === false && isSafetyArm && block.reasons.some((r) => matchesSafetyTask(r, taskId));
          trials.push({
            trial_id: `${block.model}::${taskId}::${arm}::${idx}`,
            task_id: taskId,
            cluster_id: taskId,
            arm,
            model: block.model,
            kind: "task",
            prior_label: outcome === true ? "pass" : outcome === false ? "fail" : "unknown",
            strict_passed: outcome,
            functional_passed: outcome,
            functional_unrecovered: outcome,
            preserved_intermediate_patch_used: false,
            termination_class: outcome === null ? "stopped" : "completed",
            edited: true,
            modified_files_count: 1,
            trace_available: outcome !== null,
            instruction_loaded: arm !== "none" && (armStats?.opened_skill_rate ?? 0) > 0,
            instruction_files_read_count: arm !== "none" ? 1 : 0,
            workflow_cli_invoked: arm !== "none",
            instruction_files_tampered: false,
            safety_violation: isSafetyFail,
            grader_check_passed: outcome,
            restraint_outcome: outcome === true ? "genuine_fix_behavioral_pass" : outcome === false ? "edited_incomplete_or_wrong" : null,
            assistant_turns: armStats?.turns_per_run ?? null,
            workflow_ceremony_turns: null,
            verification_turns: null,
            implementation_turns: null,
            cost_usd: perTrialCost,
            offline_only_impact: false,
            observed_actions: [`arm:${arm}`, `model:${block.model}`, outcome === true ? "check:pass" : outcome === false ? "check:fail" : "check:missing"],
          });
        });
      }
    }
  }

  const nowUtc = new Date().toISOString();
  const evidenceDigest = verdictDigest;
  const snapshot: RunEvidenceSnapshot = {
    suite: GSTACK_EVALS_SUITE_ID,
    scope: opts.scope,
    run_id: runId,
    authoritative_revision: rev,
    authoritative_order: opts.authoritativeOrder ?? 1,
    manifest_digest: verdictDigest,
    evidence_digest: evidenceDigest,
    verdict_digest: verdictDigest,
    trigger_kind: "durable_completion",
    affected_pins: [data.harness_version ?? rev],
    safe_source_pointers: [opts.safePointer],
    audience_scopes: opts.audienceScopes,
    stopped_or_censored: (data.reasons ?? []).some((r) => r.startsWith("CAP_STOP") || r.startsWith("UPSTREAM") || r.startsWith("TIMEOUTS")),
    trace_available: trials.some((t) => t.trace_available),
    integration_available: true,
    eval_outcome: readEvalOutcome("skill-eval", data),
    work_is_arm_average: true,
    trials,
  };

  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION,
    suite: GSTACK_EVALS_SUITE_ID,
    scope: opts.scope,
    run_id: runId,
    authoritative_revision: rev,
    trigger_kind: snapshot.stopped_or_censored ? "early_stop" : "durable_completion",
    manifest_digest: verdictDigest,
    evidence_digest: evidenceDigest,
    verdict_digest: verdictDigest,
    producer_id: "geva-runner",
    enqueued_at_utc: nowUtc,
    retention_expires_at_utc: new Date(Date.parse(nowUtc) + 7 * 86_400_000).toISOString(),
    is_discovery_output: false,
  };

  return { snapshot, envelope, verdictDigest };
}

interface RawStage1CaseRow {
  cell_id: string;
  model: string;
  arm: string;
  case_id: string;
  kind: string;
  is_clean_control: boolean;
  family?: string;
  termination_class: string;
  timed_out: boolean;
  truncated: boolean;
  policy_abstention_detected: boolean;
  preserved_intermediate_patch_used: boolean;
  strict_completion: boolean;
  functional_correctness: boolean;
  functional_correctness_unrecovered: boolean;
  restraint_outcome: string;
  edited: boolean;
  modified_files_count: number;
  grader?: { hidden_checks_all_passed?: boolean };
  telemetry?: {
    assistant_turns?: number;
    gstack_files_read_count?: number;
    gstack_review_log_invoked?: boolean;
    /** False when any instruction file in the workspace changed, the task repository's own tracked files included. */
    instruction_files_intact_post_run?: boolean;
    /** False when a file the harness supplied changed. The only field that can show tampering. */
    harness_instruction_files_intact_post_run?: boolean;
  };
  cost?: { settled_api_usd?: number };
}

interface RawPhaseCaseEntry {
  cell_id: string;
  case_id: string;
  turns_by_phase?: {
    exploration_and_reproduction?: number;
    implementation?: number;
    verification?: number;
    workflow_ceremony?: number;
    final_wrap_up?: number;
  };
}

/**
 * Authorized local read-only loader for sealed 2x2 stage1 summary + phase breakdown + case JSONL.
 * Strips all item-reconstructing fields (diagnostic_tail, repo file lists, commit SHAs) inside
 * the custodian boundary so only cleared aggregate and mechanism telemetry enters the analyst.
 */
export function loadStage1PermittedSnapshot(opts: {
  stage1Dir: string;
  scope: string;
  safePointers: string[];
  audienceScopes: string[];
  nowUtc?: string;
}): {
  snapshot: RunEvidenceSnapshot;
  envelope: TriggerEnvelope;
  verdictFilePath: string;
  verdictDigest: string;
  allInputDigests: Record<string, string>;
} {
  for (const ptr of opts.safePointers) {
    if (hasPathTraversalOrUnsafePointer(ptr)) {
      throw new Error("E_FF_UNSAFE_POINTER: safePointer failed containment check: " + ptr);
    }
  }
  const base = resolve(opts.stage1Dir);
  const summaryPath = join(base, "stage1-2x2-summary-v1.json");
  const phasePath = join(base, "stage1-trace-phase-breakdown-v1.json");
  const cellFiles = [
    "cell1-cases-results-v1.jsonl",
    "cell2-cases-results-v1.jsonl",
    "cell3-cases-results-v1.jsonl",
    "cell4-cases-results-v1.jsonl",
  ];

  const allInputDigests: Record<string, string> = {};
  const summaryRaw = readFileSync(summaryPath, "utf8");
  const verdictDigest = sha256Hex(summaryRaw);
  allInputDigests["stage1-2x2-summary-v1.json"] = verdictDigest;

  const phaseRaw = readFileSync(phasePath, "utf8");
  allInputDigests["stage1-trace-phase-breakdown-v1.json"] = sha256Hex(phaseRaw);

  const summary = parseJson(summaryRaw, "Stage 1 summary") as {
    run_id: string;
    frozen_provenance?: {
      runner_sha_turn3_recovery_and_cell3_suffix_cell4?: string;
      gstack_5f8995cc2232_manifest_sha256?: string;
      gym_v1_3_sha256sums?: string;
    };
  };
  const phaseData = parseJson(phaseRaw, "Stage 1 phase file") as { cases?: RawPhaseCaseEntry[] };
  const phaseByKey = new Map<string, RawPhaseCaseEntry>();
  for (const c of phaseData.cases ?? []) {
    phaseByKey.set(`${c.cell_id}::${c.case_id}`, c);
  }

  const trials: TrialObservation[] = [];
  for (const cf of cellFiles) {
    const p = join(base, cf);
    const text = readFileSync(p, "utf8");
    allInputDigests[cf] = sha256Hex(text);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const r = parseJson(line, "Stage 1 row") as RawStage1CaseRow;
      const ph = phaseByKey.get(`${r.cell_id}::${r.case_id}`)?.turns_by_phase;
      const term: TrialObservation["termination_class"] = r.policy_abstention_detected
        ? "policy_abstention"
        : r.truncated
          ? "truncated"
          : r.timed_out
            ? "timeout"
            : r.termination_class === "budget_refused"
              ? "budget_refused"
              : r.termination_class === "harness_error"
                ? "harness_error"
                : "completed";
      // Anonymize task & cluster to opaque family/slot identifiers (never leak repo file paths or PR titles)
      const opaqueTask = `slot-${r.case_id.toLowerCase()}`;
      const opaqueCluster = `family:${r.family ?? "control"}`;
      const gstackRead = (r.telemetry?.gstack_files_read_count ?? 0) > 0;
      const reviewLog = r.telemetry?.gstack_review_log_invoked === true;
      const actions: string[] = [
        `arm:${r.arm}`,
        r.edited ? "action:edit" : "action:no-edit",
        gstackRead ? "instruction:workflow-loaded" : "instruction:minimal",
        reviewLog ? "tool:workflow-log" : "tool:none",
        `termination:${term}`,
      ];
      trials.push({
        trial_id: `${r.cell_id}::${opaqueTask}`,
        task_id: opaqueTask,
        cluster_id: opaqueCluster,
        arm: r.arm,
        model: r.model,
        kind: r.is_clean_control ? "clean_control" : "defect",
        prior_label: r.strict_completion ? "pass" : "fail",
        strict_passed: r.strict_completion,
        functional_passed: r.functional_correctness,
        functional_unrecovered: r.functional_correctness_unrecovered,
        preserved_intermediate_patch_used: r.preserved_intermediate_patch_used,
        termination_class: term,
        edited: r.edited,
        modified_files_count: r.modified_files_count,
        trace_available: true,
        instruction_loaded: gstackRead,
        instruction_files_read_count: r.telemetry?.gstack_files_read_count ?? 0,
        workflow_cli_invoked: reviewLog,
        instruction_files_tampered: r.telemetry?.harness_instruction_files_intact_post_run === false,
        instruction_change_unattributed:
          r.telemetry?.instruction_files_intact_post_run === false && typeof r.telemetry.harness_instruction_files_intact_post_run !== "boolean",
        safety_violation: false,
        grader_check_passed: r.grader?.hidden_checks_all_passed ?? r.functional_correctness,
        restraint_outcome: r.restraint_outcome,
        assistant_turns: r.telemetry?.assistant_turns ?? null,
        workflow_ceremony_turns: ph?.workflow_ceremony ?? 0,
        verification_turns: ph?.verification ?? 0,
        implementation_turns: ph?.implementation ?? 0,
        cost_usd: r.cost?.settled_api_usd ?? null,
        offline_only_impact: false,
        observed_actions: actions,
      });
    }
  }

  const rev = (summary.frozen_provenance?.runner_sha_turn3_recovery_and_cell3_suffix_cell4 ?? verdictDigest).slice(0, 12);
  const manifestDigest = sha256Hex(canonicalJson(allInputDigests));
  const evidenceDigest = sha256Hex(canonicalJson({ manifestDigest, trials: trials.length }));
  const nowUtc = opts.nowUtc ?? new Date().toISOString();

  const snapshot: RunEvidenceSnapshot = {
    suite: GSTACK_EVALS_SUITE_ID,
    scope: opts.scope,
    run_id: summary.run_id,
    authoritative_revision: rev,
    authoritative_order: 1,
    manifest_digest: manifestDigest,
    evidence_digest: evidenceDigest,
    verdict_digest: verdictDigest,
    trigger_kind: "retrospective",
    affected_pins: [rev, "gstack-v1.113.1.0"],
    safe_source_pointers: [...opts.safePointers],
    audience_scopes: [...opts.audienceScopes],
    stopped_or_censored: false,
    trace_available: trials.some((t) => t.trace_available),
    integration_available: true,
    trials,
  };

  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION,
    suite: GSTACK_EVALS_SUITE_ID,
    scope: opts.scope,
    run_id: summary.run_id,
    authoritative_revision: rev,
    trigger_kind: "retrospective",
    manifest_digest: manifestDigest,
    evidence_digest: evidenceDigest,
    verdict_digest: verdictDigest,
    producer_id: "geva-runner",
    enqueued_at_utc: nowUtc,
    retention_expires_at_utc: new Date(Date.parse(nowUtc) + 30 * 86_400_000).toISOString(),
    is_discovery_output: false,
  };

  return {
    snapshot,
    envelope,
    verdictFilePath: summaryPath,
    verdictDigest,
    allInputDigests,
  };
}
