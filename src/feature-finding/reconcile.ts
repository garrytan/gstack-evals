// Copyright (c) 2026 Garry Tan. MIT License.
// Nightly missing-result reconciliation and weekly common-audience cross-suite synthesis.

import { resolve } from "node:path";
import {
  buildClaimKey,
  getScopeAcl,
  sameResult,
  sanitizeUntrustedText,
  validateTriggerEnvelope,
  type AuthPolicy,
  type PendingReference,
  type RunStanding,
  type ScopeSource,
  type SuiteId,
  type TriggerEnvelope,
} from "./contract.ts";
import { recordedFailure } from "./outcome.ts";
import { FeatureFindingStore } from "./store.ts";
import { DETAILS_WITHHELD, isHidden, readerRefusal, readerView, shownRun, shownStanding, WITHHELD, type Access, type HiddenBy, type Reader, type ReaderView } from "./visibility.ts";

export interface TerminalManifestEntry {
  envelope: TriggerEnvelope;
  authoritative_order: number;
  eligible: boolean;
  gap_reason?: string | null;
  /** Who may see an ineligible run's gap line in a store without a file. No record can keep them yet, so anything else that names any is refused. */
  audience_scopes?: string[];
  /** The runner and its result file on this machine. Without them the run is recorded but cannot be read. */
  runner?: string;
  verdict_path?: string;
  /** "set" when somebody named the envelope's scope. Anything else counts as defaulted. */
  scope_source?: ScopeSource;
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
  if (manifests.some((m) => m.audience_scopes && (m.eligible || store.isSaved))) throw new Error("audience_scopes_not_supported: a manifest names who may see a run, and no record can keep that yet, so nothing was reconciled");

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
      const alreadyGap = store.localGaps.some((g) => g.producer_id !== undefined && g.claim_key === claimKey && g.reason === reason);
      if (!alreadyGap) {
        store.localGaps.push({
          claim_key: claimKey,
          scope: env.scope,
          reason,
          at_utc: nowUtc,
          audience_scopes: clearedGapAudiences,
          producer_id: env.producer_id,
          scope_source: entry.scope_source,
          verdict_digest: env.verdict_digest,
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
          (existing.active_generation !== null && sameResult(existing, env)))
    ) {
      alreadyCommitted += 1;
      continue;
    }
    if (!isInvalidation && store.isDeadLettered(claimKey)) {
      skippedInvalid += 1;
      continue;
    }

    const preservedKind = env.trigger_kind === "correction" || env.trigger_kind === "invalidation" ? env.trigger_kind : "nightly_reconcile";
    const waiting = store.pendingReferences.filter(
      (r) =>
        !r.processed &&
        store.isReadable(r) &&
        r.envelope.producer_id === env.producer_id &&
        r.envelope.scope === env.scope &&
        r.envelope.suite === env.suite &&
        r.envelope.run_id === env.run_id &&
        r.envelope.authoritative_revision === env.authoritative_revision &&
        (preservedKind === "nightly_reconcile" || r.envelope.trigger_kind === preservedKind),
    );
    const alreadyPending = waiting.find((r) => sameResult(r.envelope, env));
    // Another result's file or runner would have this one read as something it is not
    if (!alreadyPending && waiting.length > 0) {
      skippedInvalid += 1;
      continue;
    }
    if (alreadyPending) {
      const { runner } = alreadyPending;
      if ((runner && entry.runner && runner !== entry.runner) || !store.isReadable({ envelope: env, authoritative_order: entry.authoritative_order, runner: entry.runner })) {
        skippedInvalid += 1;
        continue;
      }
      if (entry.verdict_path) alreadyPending.verdict_path ??= resolve(entry.verdict_path);
      if (entry.runner) alreadyPending.runner ??= entry.runner;
      continue;
    }
    const nightlyEnv: TriggerEnvelope = { ...env, trigger_kind: preservedKind };
    const enq = store.enqueuePendingReference(nightlyEnv, entry.authoritative_order, nowUtc, {
      ...(entry.scope_source ? { scope_source: entry.scope_source } : {}),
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
  kind: string;
  status: string;
  proposed_change: string;
  owner: string;
}

/** One recorded run in the weekly summary, with the same five fields its receipt has. */
export interface ListedRun extends RunStanding {
  run_id: string;
  runner: string;
  /** Its record in the store. */
  ref_id: string;
  scope_source: ScopeSource;
  details_withheld?: string;
}

export interface RunCount {
  runs: number;
  not_passed: number;
}

export interface WeeklySynthesisReport {
  authorized: boolean;
  generated_at_utc: string;
  scope: string;
  required_common_audience: string;
  /** Every run that was read and that this audience may see. The ones that did not pass come first. */
  runs: ListedRun[];
  /** Recorded runs nobody has read yet. They have no audience, so they are counted and never named. */
  unread_runs: RunCount;
  active_findings_inspected: number;
  cross_suite_clusters: WeeklyCrossSuiteCluster[];
  excluded_single_suite: number;
  excluded_missing_audience_clearance: number;
  excluded_unlisted_producer: number;
  evidence_gaps: string[];
  /** Lines left out of evidence_gaps: this audience may not see their run, or nobody named the run's scope. */
  evidence_gaps_withheld: number;
}

/** Every run in one scope by its newest record: the ones this reader may see by name, the rest as counts. */
function listRuns(store: FeatureFindingStore, { scope, auth }: Reader, view: ReaderView): { runs: ListedRun[]; unread: RunCount; withheld: Record<HiddenBy, RunCount> } {
  const runs: ListedRun[] = [], none = (): RunCount => ({ runs: 0, not_passed: 0 });
  const unread = none(), withheld = { producer: none(), audience: none() };
  const list = (standing: Parameters<typeof shownStanding>[0], run: { run_id: string; runner: string }, ref_id: string, access: Access): void => {
    if (isHidden(access)) count(withheld[access], standing.outcome !== "evaluation_failed");
    else runs.push({ ...shownStanding(standing, access), ...shownRun(run, access), ref_id, scope_source: access === "details" ? "set" : "defaulted" });
  };
  const count = (into: RunCount, passed: boolean): void => {
    into.runs += 1;
    if (!passed) into.not_passed += 1;
  };
  const byRun = new Map<string, PendingReference[]>();
  for (const r of store.pendingReferences) {
    if (r.envelope.scope !== scope || r.envelope.trigger_kind === "invalidation") continue;
    const run = `${r.envelope.suite}::${r.envelope.run_id}`;
    byRun.set(run, [...(byRun.get(run) ?? []), r]);
  }
  const keyOf = ({ envelope: e }: PendingReference) => buildClaimKey(e.scope, e.suite, e.run_id, e.authoritative_revision);
  for (const all of byRun.values()) {
    // What waits from a producer the policy does not list is never read, so it stands only for that producer's own result
    // A result that was taken back stands for its run only while no other does
    const newest = (of: PendingReference[]) => store.currentRecord(of.filter((r) => !store.tookBack(r))) ?? store.currentRecord(of);
    const read = newest(all.filter((r) => r.processed));
    const counts = (r: PendingReference) => r.processed || auth.allowedProducers.has(r.envelope.producer_id) || r.envelope.producer_id === read?.envelope.producer_id;
    const ref = newest(all.filter(counts)) ?? newest(all) ?? all.findLast((r) => !r.processed);
    if (!ref) continue;
    const runner = ref.runner ?? "unknown-runner", env = ref.envelope, { run_id } = env;
    const receiptOf = (r: PendingReference) => (r.processed ? store.receipts.findLast((x) => x.claim_key === keyOf(r)) : undefined), receipt = receiptOf(ref);
    // A run that failed counts as failed until a newer result is read
    const failed = (r: PendingReference) => !store.tookBack(r) && (receiptOf(r)?.outcome ?? (recordedFailure(r.runner ?? "unknown-runner", store.decisionOf(r, auth)) && "evaluation_failed")) === "evaluation_failed";
    if (receipt) list(receipt, { run_id, runner: receipt.runner }, receipt.ref_id, view.receipt(receipt));
    else count(unread, ![ref, ...(read ? [read] : []), ...all.filter((r) => !r.processed && counts(r) && store.stands(r))].some(failed));
  }
  const failedFirst = (r: ListedRun) => (r.outcome === "evaluation_failed" ? 0 : 1);
  return { runs: runs.sort((a, b) => failedFirst(a) - failedFirst(b)), unread, withheld };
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
  const reader = { scope, audiences: [requiredCommonAudience], auth };
  if (!auth || readerRefusal(reader)) {
    return {
      authorized: false,
      generated_at_utc: nowUtc,
      scope,
      required_common_audience: requiredCommonAudience,
      runs: [],
      unread_runs: { runs: 0, not_passed: 0 },
      active_findings_inspected: 0,
      cross_suite_clusters: [],
      excluded_single_suite: 0,
      excluded_missing_audience_clearance: 0,
      excluded_unlisted_producer: 0,
      evidence_gaps_withheld: 0,
      evidence_gaps: [!auth || !auth.available ? "auth_unavailable_fail_closed" : "audience_not_authorized_for_scope"],
    };
  }
  const view = readerView(store, reader);
  const clusters: WeeklyCrossSuiteCluster[] = [];
  let activeInspected = 0;
  let excludedSingleSuite = 0;
  let excludedAudience = 0;
  let excludedProducer = 0;

  for (const f of store.findings.values()) {
    if (f.scope !== scope || f.state !== "active") continue;
    activeInspected += 1;
    if (!f.audiences.includes(requiredCommonAudience)) {
      excludedAudience += 1;
      continue;
    }
    const { access, ...shown } = view.finding(f);
    if (isHidden(access)) {
      if (access === "producer") excludedProducer += 1;
      else excludedAudience += 1;
      continue;
    }
    const suites = new Set(f.supporting_keys.map((k) => store.contributions.get(k)!.suite));
    if (suites.size < 2) {
      excludedSingleSuite += 1;
      continue;
    }
    clusters.push({
      canonical_finding_id: access === "details" ? f.canonical_finding_id : WITHHELD,
      scope,
      common_audience: requiredCommonAudience,
      suites: [...suites].sort() as SuiteId[],
      support_count: f.support_count,
      finding_version: f.version,
      kind: f.summary_fields.kind ?? "unknown",
      ...shown,
    });
  }

  clusters.sort((a, b) => {
    if (b.suites.length !== a.suites.length) return b.suites.length - a.suites.length;
    if (b.support_count !== a.support_count) return b.support_count - a.support_count;
    return a.canonical_finding_id < b.canonical_finding_id ? -1 : 1;
  });

  const scopeGaps = store.localGaps.filter((g) => g.scope === scope), gapAccess = scopeGaps.map((g) => view.gap(g));
  const gaps = scopeGaps.filter((_, i) => gapAccess[i] === "details").map((g) => `${g.claim_key}: ${g.reason}`), shownGaps = gaps.length;

  const { runs, unread, withheld } = listRuns(store, reader, view);
  for (const [why, said] of [["audience", "are cleared only for another audience"], ["producer", "were recorded by a producer the policy does not list"]] as const) {
    const { runs: n, not_passed } = withheld[why];
    if (n > 0) gaps.push(`runs_withheld: ${n} run(s), ${not_passed} of which did not pass, ${said}`);
  }
  if (gapAccess.includes("outline") || runs.some((r) => r.details_withheld)) gaps.push(DETAILS_WITHHELD);

  return {
    authorized: true,
    generated_at_utc: nowUtc,
    scope,
    required_common_audience: requiredCommonAudience,
    runs,
    unread_runs: unread,
    active_findings_inspected: activeInspected,
    cross_suite_clusters: clusters,
    excluded_single_suite: excludedSingleSuite,
    excluded_missing_audience_clearance: excludedAudience,
    excluded_unlisted_producer: excludedProducer,
    evidence_gaps: gaps,
    evidence_gaps_withheld: scopeGaps.length - shownGaps,
  };
}
