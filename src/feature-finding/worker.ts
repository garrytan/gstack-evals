// Copyright (c) 2026 Garry Tan. MIT License.
// Turns the runs the eval runners recorded into receipts, one store transaction per run.

import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  CANONICAL_SKILL_SHA256,
  formatAnalysisGeneration,
  buildClaimKey,
  readerAccepts,
  sameResult,
  sha256File,
  sha256Hex,
  validateTriggerEnvelope,
  verifyCanonicalSkillPin,
  type AuthPolicy,
  type PendingReference,
  type RunEvidenceSnapshot,
  type RunReceipt,
  type ScopeSource,
  type SkillPinCheck,
} from "./contract.ts";
import { loadSkillEvalVerdictSnapshot, processTriggerEnvelope } from "./adapter.ts";
import { missingEvidence, receiptOutcome, recordedFailure, recordedVerdictFields, settleEvalOutcome } from "./outcome.ts";
import { FeatureFindingStore } from "./store.ts";
import { DETAILS_WITHHELD, isHidden, readerRefusal, readerView, shownReason, shownReceipt, shownRun } from "./visibility.ts";

export interface WaitingRun {
  ref_id: string;
  runner: string;
  run_id: string;
  reason: string;
  scope_source: ScopeSource;
  details_withheld?: string;
}

/** Every reason written here. None quotes a run, so each can be shown for a run whose details are withheld. */
const WAITING = {
  closed: "another process closed it",
  off: "processing is switched off",
  late: "it was recorded while this command was running; run the command again",
  otherReader: "it was first read for another audience",
  noFile: "the record names no result file, and a missed run cannot be added later yet",
  noRunner: "the record names no runner, so its result cannot be read until one is named",
  gone: "its result file is missing",
  changed: "its result file changed after the run was recorded",
  unreadable: "its result file, or the store, could not be read or written",
} as const;

export interface PendingRunReport {
  store_path: string;
  scope: string;
  consumer_enabled: boolean;
  /** Pending runs this call finished. */
  processed: number;
  waiting: WaitingRun[];
  /** Waiting runs this reader may not see, so they are counted and never named. */
  waiting_withheld: number;
  /** Every receipt the store holds for this scope that every named audience may read, so a report lost to a crash is complete on the next call. */
  receipts: RunReceipt[];
  receipts_withheld: number;
}

function readResult(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Only skill-eval's trials are read today. The other runners' trials are not. */
function loadSnapshot(ref: PendingReference, audiences: string[]): RunEvidenceSnapshot {
  const env = ref.envelope;
  const runner = ref.runner ?? "unknown-runner";
  const pointer = `${runner}/${basename(ref.verdict_path!)}`;
  if (runner === "skill-eval") {
    const { snapshot } = loadSkillEvalVerdictSnapshot({
      verdictPath: ref.verdict_path!,
      scope: env.scope,
      runId: env.run_id,
      authoritativeRevision: env.authoritative_revision,
      authoritativeOrder: ref.authoritative_order,
      safePointer: pointer,
      audienceScopes: audiences,
    });
    return { ...snapshot, eval_outcome: settleEvalOutcome(runner, readResult(ref.verdict_path!), ref.decision) };
  }
  return {
    suite: env.suite,
    scope: env.scope,
    run_id: env.run_id,
    authoritative_revision: env.authoritative_revision,
    authoritative_order: ref.authoritative_order,
    manifest_digest: env.manifest_digest,
    evidence_digest: env.evidence_digest,
    verdict_digest: env.verdict_digest,
    trigger_kind: env.trigger_kind,
    affected_pins: [env.authoritative_revision],
    safe_source_pointers: [pointer],
    audience_scopes: audiences,
    stopped_or_censored: env.trigger_kind === "early_stop",
    trace_available: false,
    integration_available: false,
    eval_outcome: settleEvalOutcome(runner, readResult(ref.verdict_path!), ref.decision),
    integration_gap_reason: `no_trial_loader: feature finding does not read ${runner}'s trials yet, so no trial was read and nothing is known about this run`,
    trials: [],
  };
}

/** Reads one recorded run inside a store transaction. Returns why it is still waiting, or null once it has a receipt. */
function processReference(
  store: FeatureFindingStore,
  recordedRef: PendingReference,
  opts: { audiences: string[]; auth: AuthPolicy; skillPath: string; nowUtc: string; verifySkillPin?: (path: string) => SkillPinCheck },
): string | null {
  const ref = { ...recordedRef, decision: store.decisionOf(recordedRef, opts.auth) }, env = ref.envelope;
  // Every path below can close the record or publish its reasons, so a record the policy refuses goes no further
  const allowed = validateTriggerEnvelope(env, opts.auth);
  if (!allowed.ok) return allowed.reason;
  if (!readerAccepts(ref.runner, env)) return "snapshot_envelope_mismatch";
  const view = readerView(store, { scope: env.scope, audiences: opts.audiences, auth: opts.auth });
  if (isHidden(view.unread(ref))) return WAITING.otherReader;
  // Everyone the run is for gets the receipt, whoever reads it
  const audiences = view.receiptAudiences(env);
  const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
  const generation = formatAnalysisGeneration();
  const recorded = recordedVerdictFields(ref.runner ?? "unknown-runner", ref.decision);
  const receipt = (status: string, record: RunReceipt["record"], standing: Pick<RunReceipt, "outcome" | "evidence" | "outcome_reason"> & { eval_state?: RunReceipt["eval_state"] }): RunReceipt => ({
    outcome: standing.outcome,
    ...recorded,
    ...(standing.eval_state && recorded.eval_verdict !== null ? { eval_state: standing.eval_state } : {}),
    evidence: standing.evidence,
    outcome_reason: standing.outcome_reason,
    receipt_id: "ffr_" + sha256Hex(`${claimKey}|${generation}`).slice(0, 16),
    ref_id: ref.ref_id,
    runner: ref.runner ?? "unknown-runner",
    scope: env.scope,
    audience_scopes: audiences,
    run_id: env.run_id,
    authoritative_revision: env.authoritative_revision,
    claim_key: claimKey,
    analysis_generation: generation,
    status,
    recorded_at_utc: ref.enqueued_at_utc,
    processed_at_utc: opts.nowUtc,
    record,
    scope_source: ref.scope_source ?? "defaulted",
  });

  const needsEvidence = env.trigger_kind !== "invalidation";
  const id = receipt("", null, { outcome: "no_evidence", evidence: "insufficient", outcome_reason: null }).receipt_id;
  const claim = store.claims.get(claimKey);
  const sameAsClaim = claim !== undefined && sameResult(claim, env);
  if (
    needsEvidence &&
    sameAsClaim &&
    store.receipts.some((r) => r.receipt_id === id && r.status !== "evidence_expired")
  ) {
    store.markReferenceProcessed(ref.ref_id, opts.nowUtc);
    return null;
  }
  const missing = !needsEvidence
    ? null
    : !ref.verdict_path
      ? WAITING.noFile
      : !existsSync(ref.verdict_path)
        ? WAITING.gone
        : sha256File(ref.verdict_path) !== env.verdict_digest
          ? WAITING.changed
          : null;
  if (missing) {
    if (Date.parse(opts.nowUtc) <= Date.parse(env.retention_expires_at_utc)) return missing;
    // An expired receipt would hide the real one. The same result needs no second one, and a changed one must stay in sight.
    if (store.receipts.some((r) => r.claim_key === claimKey && r.status !== "evidence_expired")) {
      if (!sameAsClaim) return "conflicting_evidence_digest";
      store.markReferenceProcessed(ref.ref_id, opts.nowUtc);
      return null;
    }
    // A record its run has moved past, or that contradicts it, never held this run's result, so no receipt may say it did
    const refusal = store.claimRefusal(env, ref.authoritative_order);
    if (refusal === "stale_authoritative_revision") {
      store.markReferenceProcessed(ref.ref_id, opts.nowUtc, "superseded");
      return null;
    }
    if (refusal) return refusal;
    // The claim keeps this result's place in its run, so nothing older or different can take it later
    store.claimRun(env, opts.auth, opts.nowUtc, ref.authoritative_order, ref.scope_source, true);
    store.claims.get(claimKey)!.read ??= "expired";
    const failure = recordedFailure(ref.runner ?? "unknown-runner", ref.decision);
    store.recordReceipt(receipt("evidence_expired", null, { outcome: receiptOutcome(failure === null, null), evidence: "expired", outcome_reason: failure ?? `nobody read the run in time: ${missing}` }));
    return null;
  }

  if (needsEvidence && !ref.runner) return WAITING.noRunner;

  // Each call of the command is one deliberate retry, so an earlier dead letter must not hide the real reason
  store.clearDeadLetter(claimKey, opts.nowUtc);
  const res = processTriggerEnvelope({
    store,
    envelope: env,
    auth: opts.auth,
    skillPath: opts.skillPath,
    authoritativeOrder: ref.authoritative_order,
    scopeSource: ref.scope_source,
    pending: true,
    loadAuthorizedSnapshot: () => loadSnapshot(ref, audiences),
    verifyVerdictDigestAfter: () => sha256File(ref.verdict_path!),
    nowUtc: opts.nowUtc,
    ...(opts.verifySkillPin ? { verifySkillPin: opts.verifySkillPin } : {}),
  });
  if (!res.ok) return res.reason ?? res.status;
  const record = res.record ?? null;
  const outcome = res.outcome ?? receiptOutcome(null, record), failure = record?.evidence_gaps.find((g) => g.startsWith("eval_not_passed: "));
  store.recordReceipt(receipt(res.status, record, { outcome, eval_state: res.eval_state, evidence: res.evidence ?? "insufficient", outcome_reason: failure ?? (outcome === "no_evidence" ? missingEvidence(record) : null) }));
  return null;
}

/**
 * Gives every pending run in one scope its receipt. Each run's claim, findings and receipt land in one transaction, so a
 * process killed at any point leaves that run either untouched or finished, and calling this again completes the rest.
 */
export function processPendingRuns(opts: {
  storePath: string;
  scope: string;
  audiences: string[];
  auth: AuthPolicy;
  skillPath: string;
  nowUtc?: string;
  verifySkillPin?: (path: string) => SkillPinCheck;
}): PendingRunReport {
  const pin = (opts.verifySkillPin ?? verifyCanonicalSkillPin)(opts.skillPath);
  if (!pin.ok || pin.sha256 !== CANONICAL_SKILL_SHA256) throw new Error("E_FF_SKILL_PIN " + (pin.reason ?? "skill_sha256_mismatch"));
  const refusal = readerRefusal(opts);
  if (refusal) throw new Error("E_FF_AUTH_FAIL_CLOSED " + refusal);

  const reasons = new Map<string, string>();
  let processed = 0;
  const unread = (store: FeatureFindingStore) => store.pendingReferences.filter((r) => !r.processed && r.envelope.scope === opts.scope);
  for (const { ref_id } of unread(FeatureFindingStore.loadFromFile(opts.storePath))) {
    let reason: string | null;
    try {
      reason = FeatureFindingStore.mutateFile(opts.storePath, (store) => {
        const ref = store.pendingReferences.find((r) => r.ref_id === ref_id);
        if (!ref || ref.processed) return WAITING.closed;
        store.applyConsumerSwitch(process.env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED, new Date().toISOString());
        if (!store.consumerEnabled) return WAITING.off;
        return processReference(store, ref, { ...opts, nowUtc: opts.nowUtc ?? new Date().toISOString() });
      });
    } catch (err) {
      // A file error's message holds the path the runner recorded
      reason = (err as NodeJS.ErrnoException).syscall ? WAITING.unreadable : err instanceof Error ? err.message : String(err);
    }
    if (reason === null) processed += 1;
    else reasons.set(ref_id, reason);
  }

  // A runner can record or correct a run while this call works, so what is left comes from the store as it is now
  const final = FeatureFindingStore.loadFromFile(opts.storePath);
  const view = readerView(final, opts), left = unread(final);
  const waiting = left.flatMap((ref): WaitingRun[] => {
    const access = view.unread(ref), { ref_id, runner = "unknown-runner", envelope } = ref;
    if (isHidden(access)) return [];
    const reason = shownReason(reasons.get(ref_id) ?? WAITING.late, access, Object.values(WAITING));
    return [{ ref_id, ...shownRun({ run_id: envelope.run_id, runner }, access), reason, scope_source: access === "details" ? "set" : "defaulted", ...(access === "details" ? {} : { details_withheld: DETAILS_WITHHELD }) }];
  });
  const inScope = final.receipts.filter((r) => r.scope === opts.scope), receipts = inScope.map((r) => [r, view.receipt(r)] as const).filter(([, a]) => !isHidden(a)).map(([r, a]) => shownReceipt(r, a));
  return {
    store_path: opts.storePath,
    scope: opts.scope,
    consumer_enabled: final.consumerEnabled,
    processed,
    waiting,
    waiting_withheld: left.length - waiting.length,
    receipts,
    receipts_withheld: inScope.length - receipts.length,
  };
}
