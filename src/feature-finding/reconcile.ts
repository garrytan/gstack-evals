// Copyright (c) 2026 Garry Tan. MIT License.
// Nightly missing-result reconciliation and weekly common-audience cross-suite synthesis.

import { resolve } from "node:path";
import {
  buildClaimKey,
  getScopeAcl,
  sanitizeUntrustedText,
  validateTriggerEnvelope,
  type AuthPolicy,
  type SuiteId,
  type TriggerEnvelope,
} from "./contract.ts";
import { receiptOutcome, recordedFailure } from "./outcome.ts";
import { FeatureFindingStore } from "./store.ts";

export interface TerminalManifestEntry {
  envelope: TriggerEnvelope;
  authoritative_order: number;
  eligible: boolean;
  gap_reason?: string | null;
  audience_scopes?: string[];
  /** The runner and its result file on this machine. Without them the run is recorded but cannot be read. */
  runner?: string;
  verdict_path?: string;
}

export interface ReconcileReport {
  reconciled_at_utc: string;
  scanned_manifests: number;
  already_committed: number;
  enqueued_missing: number;
  skipped_discovery_outputs: number;
  skipped_stale_or_invalid: number;
  local_gaps_recorded: number;
  consumer_enabled: boolean;
  missing_claim_keys: string[];
}

/**
 * Nightly missing-result reconciliation against terminal manifests.
 * Idempotent: skips already-committed runs, refuses discovery outputs (zero recursive wakes),
 * records local permission/budget gaps without blocking eligible runs, and honors rollback state.
 */
export function reconcileMissingResults(opts: {
  store: FeatureFindingStore;
  manifests: readonly TerminalManifestEntry[];
  auth: AuthPolicy;
  nowUtc: string;
}): ReconcileReport {
  const { store, manifests, auth, nowUtc } = opts;
  let alreadyCommitted = 0;
  let enqueuedMissing = 0;
  let skippedDiscovery = 0;
  let skippedInvalid = 0;
  let localGaps = 0;
  const missingClaimKeys: string[] = [];

  for (const entry of manifests) {
    const env = entry.envelope;
    if (env.is_discovery_output !== false) {
      skippedDiscovery += 1;
      continue;
    }
    const validEnv = validateTriggerEnvelope(env, auth);
    if (!validEnv.ok) {
      skippedInvalid += 1;
      continue;
    }

    const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
    if (!entry.eligible) {
      const reason = sanitizeUntrustedText(entry.gap_reason ?? "ineligible_or_missing_permission", 240);
      const scopeAcl = getScopeAcl(auth, env.scope);
      const clearedGapAudiences = entry.audience_scopes && scopeAcl
        ? [...new Set(entry.audience_scopes.filter((a) => scopeAcl.has(a)))].sort()
        : [];
      const alreadyGap = store.localGaps.some((g) => g.claim_key === claimKey && g.reason === reason);
      if (!alreadyGap) {
        store.localGaps.push({
          claim_key: claimKey,
          scope: env.scope,
          reason,
          at_utc: nowUtc,
          audience_scopes: clearedGapAudiences,
        });
        localGaps += 1;
      }
      continue;
    }

    const isInvalidation = env.trigger_kind === "invalidation";
    const existing = store.claims.get(claimKey);
    if (
      existing &&
      (isInvalidation
        ? existing.invalidated
        : existing.invalidated ||
          (existing.active_generation !== null &&
            existing.evidence_digest === env.evidence_digest &&
            existing.verdict_digest === env.verdict_digest &&
            existing.manifest_digest === env.manifest_digest))
    ) {
      alreadyCommitted += 1;
      continue;
    }
    if (!isInvalidation && store.isDeadLettered(claimKey)) {
      skippedInvalid += 1;
      continue;
    }

    const preservedKind = env.trigger_kind === "correction" || env.trigger_kind === "invalidation" ? env.trigger_kind : "nightly_reconcile";
    const alreadyPending = store.pendingReferences.find(
      (r) =>
        !r.processed &&
        r.envelope.scope === env.scope &&
        r.envelope.suite === env.suite &&
        r.envelope.run_id === env.run_id &&
        r.envelope.authoritative_revision === env.authoritative_revision &&
        (preservedKind === "nightly_reconcile" || r.envelope.trigger_kind === preservedKind),
    );
    if (alreadyPending) {
      if (!alreadyPending.verdict_path && entry.verdict_path) {
        alreadyPending.verdict_path = resolve(entry.verdict_path);
        if (entry.runner) alreadyPending.runner = entry.runner;
      }
      continue;
    }
    const nightlyEnv: TriggerEnvelope = { ...env, trigger_kind: preservedKind };
    const enq = store.enqueuePendingReference(nightlyEnv, entry.authoritative_order, nowUtc, {
      ...(entry.runner ? { runner: entry.runner } : {}),
      ...(entry.verdict_path ? { verdict_path: resolve(entry.verdict_path) } : {}),
    });
    if (!enq.ok) {
      skippedInvalid += 1;
      continue;
    }
    if (!enq.duplicate) {
      enqueuedMissing += 1;
      missingClaimKeys.push(claimKey);
    }
  }

  store.save();
  return {
    reconciled_at_utc: nowUtc,
    scanned_manifests: manifests.length,
    already_committed: alreadyCommitted,
    enqueued_missing: enqueuedMissing,
    skipped_discovery_outputs: skippedDiscovery,
    skipped_stale_or_invalid: skippedInvalid,
    local_gaps_recorded: localGaps,
    consumer_enabled: store.consumerEnabled,
    missing_claim_keys: missingClaimKeys,
  };
}

export interface WeeklyCrossSuiteCluster {
  canonical_finding_id: string;
  scope: string;
  common_audience: string;
  suites: SuiteId[];
  support_count: number;
  finding_version: number;
  status: string;
  proposed_change: string;
  owner: string;
}

export interface FailedRun {
  outcome: "evaluation_failed";
  run_id: string;
  runner: string;
  /** Whether a receipt exists, nobody has read the record yet, or its result file was gone when someone did. */
  state: "read" | "unread" | "expired";
  reason: string;
}

export interface UnreadRun {
  run_id: string;
  runner: string;
  recorded_at_utc: string;
}

export interface WeeklySynthesisReport {
  authorized: boolean;
  generated_at_utc: string;
  scope: string;
  required_common_audience: string;
  /** Every run whose eval did not pass, whether or not anyone has read it. */
  failed_runs: FailedRun[];
  /** Every run that was recorded and has no receipt yet. */
  unread_runs: UnreadRun[];
  active_findings_inspected: number;
  cross_suite_clusters: WeeklyCrossSuiteCluster[];
  excluded_single_suite: number;
  excluded_missing_audience_clearance: number;
  evidence_gaps: string[];
}

/** The runs in one scope that did not pass and the ones nobody has read, each run by its newest record. */
function listRuns(store: FeatureFindingStore, scope: string, audience: string): Pick<WeeklySynthesisReport, "failed_runs" | "unread_runs"> & { withheld: number } {
  let withheld = 0;
  const failed_runs: FailedRun[] = [], unread_runs: UnreadRun[] = [];
  const latest = new Map(store.pendingReferences.filter((r) => r.envelope.scope === scope && r.envelope.trigger_kind !== "invalidation").map((r) => [r.envelope.run_id, r]));
  for (const [run_id, ref] of latest) {
    const runner = ref.runner ?? "unknown-runner", env = ref.envelope;
    const failure = recordedFailure(ref.decision);
    if (!ref.processed) {
      unread_runs.push({ run_id, runner, recorded_at_utc: ref.enqueued_at_utc });
      if (receiptOutcome(failure === null, null) === "evaluation_failed") failed_runs.push({ outcome: "evaluation_failed", run_id, runner, state: "unread", reason: failure! });
      continue;
    }
    const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
    const receipt = store.receipts.findLast((r) => r.claim_key === claimKey);
    if (receipt?.outcome !== "evaluation_failed") continue;
    if (!receipt.audience_scopes.includes(audience)) withheld += 1;
    else {
      failed_runs.push({ outcome: "evaluation_failed", run_id, runner, state: receipt.status === "evidence_expired" ? "expired" : "read", reason: receipt.outcome_reason ?? failure ?? "no reason given" });
    }
  }
  // A verdict file read directly with --verdict leaves a claim and no record
  for (const g of store.localGaps) {
    const run_id = store.claims.get(g.claim_key)?.run_id;
    if (g.scope !== scope || run_id === undefined || latest.has(run_id) || !g.reason.startsWith("eval_not_passed: ")) continue;
    if (!g.audience_scopes?.includes(audience)) withheld += 1;
    else failed_runs.push({ outcome: "evaluation_failed", run_id, runner: "skill-eval", state: "read", reason: g.reason });
  }
  return { failed_runs, unread_runs, withheld };
}

/**
 * Weekly cross-suite synthesis consumer: joins recurring mechanisms across >=2 suites
 * using ONLY active findings cleared for the required common audience within one scope.
 */
export function runWeeklyCrossSuiteSynthesis(opts: {
  store: FeatureFindingStore;
  scope: string;
  requiredCommonAudience: string;
  nowUtc: string;
  auth: AuthPolicy;
}): WeeklySynthesisReport {
  const { store, scope, requiredCommonAudience, nowUtc, auth } = opts;
  const scopeAcl = auth ? getScopeAcl(auth, scope) : null;
  if (!auth || !auth.available || !scopeAcl || !scopeAcl.has(requiredCommonAudience)) {
    return {
      authorized: false,
      generated_at_utc: nowUtc,
      scope,
      required_common_audience: requiredCommonAudience,
      failed_runs: [],
      unread_runs: [],
      active_findings_inspected: 0,
      cross_suite_clusters: [],
      excluded_single_suite: 0,
      excluded_missing_audience_clearance: 0,
      evidence_gaps: [!auth || !auth.available ? "auth_unavailable_fail_closed" : "audience_not_authorized_for_scope"],
    };
  }
  const clusters: WeeklyCrossSuiteCluster[] = [];
  let activeInspected = 0;
  let excludedSingleSuite = 0;
  let excludedAudience = 0;

  for (const f of store.findings.values()) {
    if (f.scope !== scope || f.state !== "active") continue;
    activeInspected += 1;
    if (!f.audiences.includes(requiredCommonAudience)) {
      excludedAudience += 1;
      continue;
    }
    const suites = new Set<SuiteId>();
    let clearedSupportCount = 0;
    for (const k of f.supporting_keys) {
      const c = store.contributions.get(k);
      if (c && c.scope === scope && c.audience_scopes.includes(requiredCommonAudience)) {
        suites.add(c.suite);
        clearedSupportCount += 1;
      }
    }
    if (clearedSupportCount < f.supporting_keys.length) {
      excludedAudience += 1;
      continue;
    }
    if (suites.size < 2) {
      excludedSingleSuite += 1;
      continue;
    }
    clusters.push({
      canonical_finding_id: f.canonical_finding_id,
      scope,
      common_audience: requiredCommonAudience,
      suites: [...suites].sort() as SuiteId[],
      support_count: f.support_count,
      finding_version: f.version,
      status: f.summary_fields.status ?? "unknown",
      proposed_change: f.summary_fields.proposed_change ?? "",
      owner: f.summary_fields.owner ?? "unassigned",
    });
  }

  clusters.sort((a, b) => {
    if (b.suites.length !== a.suites.length) return b.suites.length - a.suites.length;
    if (b.support_count !== a.support_count) return b.support_count - a.support_count;
    return a.canonical_finding_id < b.canonical_finding_id ? -1 : 1;
  });

  const gaps = store.localGaps
    .filter((g) => g.scope === scope && Array.isArray(g.audience_scopes) && g.audience_scopes.includes(requiredCommonAudience))
    .map((g) => `${g.claim_key}: ${g.reason}`);

  const { failed_runs, unread_runs, withheld } = listRuns(store, scope, requiredCommonAudience);
  if (withheld > 0) gaps.push(`failed_runs_withheld: ${withheld} run(s) did not pass and are cleared only for another audience`);

  return {
    authorized: true,
    generated_at_utc: nowUtc,
    scope,
    required_common_audience: requiredCommonAudience,
    failed_runs,
    unread_runs,
    active_findings_inspected: activeInspected,
    cross_suite_clusters: clusters,
    excluded_single_suite: excludedSingleSuite,
    excluded_missing_audience_clearance: excludedAudience,
    evidence_gaps: gaps,
  };
}
