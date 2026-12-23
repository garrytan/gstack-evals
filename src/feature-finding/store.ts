// Copyright (c) 2026 Garry Tan. MIT License.
// Durable, crash-safe coordinator and state store for eval-feature-finding.
// Enforces atomic claims, fenced leases, bounded retries, canonical lock ordering,
// generation replacement, ACL revocation, monotonic consumer outbox delivery, and rollback.

import { Database } from "bun:sqlite";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  CANONICAL_SKILL_SHA256,
  buildClaimKey,
  buildContributionKey,
  canonicalJson,
  canonicalLockOrder,
  compareAnalysisGeneration,
  getScopeAcl,
  malformedEnvelope,
  readerAccepts,
  sameResult,
  sanitizeUntrustedText,
  sha256Hex,
  validateFindingContribution,
  validateTriggerEnvelope,
  type AccessRevocationEvent,
  type AuthPolicy,
  type CanonicalFindingState,
  type ClaimRecord,
  type FailureRecord,
  type FindingContribution,
  type HistoryEntry,
  type LeaseRecord,
  type LocalGapRecord,
  type OutboxDeliveryRecord,
  type PendingReference,
  type QuarantineRecord,
  type RunReceipt,
  type ScopeSource,
  type SuiteId,
  type TriggerEnvelope,
} from "./contract.ts";
import { addedDecision, missingEvidence, withEarlierFailure } from "./outcome.ts";

export interface ClaimRunResult {
  status: "claimed" | "existing" | "quarantined" | "rejected" | "stale_rejected";
  claim_key?: string;
  superseded_claim_key?: string | null;
  reason?: string;
}

export interface CommitAnalysisParams {
  claim_key: string;
  analysis_generation: string;
  skill_sha256: string;
  verdict_digest_after: string;
  trace_available: boolean;
  /** False when nothing was found but the eval did not pass. Defaults to true. */
  true_zero?: boolean;
  contributions: FindingContribution[];
  auth: AuthPolicy;
  nowUtc: string;
  fence_token?: number;
  nowMs?: number;
  generation_order?: number;
  budget_or_permission_gap?: string | null;
  gap_audiences?: string[];
  /** Set by processPendingRuns, which has checked who this result is for and writes its receipt. */
  pending?: boolean;
}

export interface CommitAnalysisResult {
  ok: boolean;
  status: string;
  reason?: string;
}

export interface SerializedStoreState {
  schema_version: "1.0.0";
  consumerEnabled: boolean;
  outboxSeq: number;
  historySeq: number;
  fenceSeq: number;
  refSeq: number;
  maxRetries: number;
  claims: Array<[string, ClaimRecord]>;
  latestClaimByRun: Array<[string, { claim_key: string; authoritative_order: number }]>;
  contributions: Array<[string, FindingContribution]>;
  findings: Array<[string, CanonicalFindingState]>;
  outbox: OutboxDeliveryRecord[];
  quarantine: QuarantineRecord[];
  leases: Array<[string, LeaseRecord]>;
  failures: FailureRecord[];
  pendingReferences: PendingReference[];
  lockHistory: string[][];
  accessControllerRevocations: AccessRevocationEvent[];
  consumerAppliedVersion: Array<[string, number]>;
  /** Holds consumerAppliedVersion once NEEDS_UPDATE stands there. */
  consumerVersions?: Array<[string, number]>;
  consumerState: Array<[string, { version: number; kind: string; finding_id: string }]>;
  localGaps: LocalGapRecord[];
  historyLog: HistoryEntry[];
  receipts?: RunReceipt[];
}

function runIndexKey(scope: string, suite: SuiteId, runId: string): string {
  return `${scope}::run::${suite}::${runId}`;
}

type RunResult = Pick<TriggerEnvelope, "scope" | "suite" | "run_id" | "verdict_digest" | "evidence_digest" | "manifest_digest">;
const sameRun = (a: RunResult, b: RunResult) => a.scope === b.scope && a.suite === b.suite && a.run_id === b.run_id;

/** Records are numbered as they arrive. */
const recorded = (r: PendingReference) => Number(r.ref_id.slice("ref_".length));

export const PENDING_ONLY = "store_is_read_with_pending_only";

/**
 * Stands where a version from before readerGroups looks for a list, once anything in the store was read. That version would
 * show and record what comes next for the wrong people. It fails on this instead, before it changes anything.
 */
const NEEDS_UPDATE = "update gstack-evals to open this store";

/**
 * A store with a file is shared by many readers. processPendingRuns and the weekly summary decide what each of them gets, and
 * once anybody has read from the file they are the only way in. A store without a file belongs to the code that made it: that
 * code holds everything in it, so nothing in it is kept from anyone.
 */
export class FeatureFindingStore {
  public claims = new Map<string, ClaimRecord>();
  public latestClaimByRun = new Map<string, { claim_key: string; authoritative_order: number }>();
  public contributions = new Map<string, FindingContribution>();
  public findings = new Map<string, CanonicalFindingState>();
  public outbox: OutboxDeliveryRecord[] = [];
  public quarantine: QuarantineRecord[] = [];
  public leases = new Map<string, LeaseRecord>();
  public failures: FailureRecord[] = [];
  public pendingReferences: PendingReference[] = [];
  public lockHistory: string[][] = [];
  public accessControllerRevocations: AccessRevocationEvent[] = [];
  public consumerEnabled = true;
  public consumerAppliedVersion = new Map<string, number>();
  public consumerState = new Map<string, { version: number; kind: string; finding_id: string }>();
  public localGaps: LocalGapRecord[] = [];
  public historyLog: HistoryEntry[] = [];
  public receipts: RunReceipt[] = [];
  public maxRetries: number;

  private outboxSeq = 0;
  private historySeq = 0;
  private fenceSeq = 0;
  private refSeq = 0;
  private filePath: string | null;
  private inTransaction = false;
  /** Digest of the file this copy was read from or last wrote, or null when there was no file. */
  private savedDigest: string | null = null;

  constructor(opts: { filePath?: string; maxRetries?: number } = {}) {
    this.filePath = opts.filePath ?? null;
    this.maxRetries = opts.maxRetries ?? 3;
  }

  /**
   * One writer at a time per store file. The lock is SQLite's own file lock on <store>.lockdb, so the kernel drops it
   * when its holder dies: a killed process never blocks the next one, and no lock is ever broken by age.
   * It covers processes on one machine only.
   */
  private static acquireFileLock(filePath: string, timeoutMs = 10_000): () => void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const lockPath = filePath + ".lockdb";
    closeSync(openSync(lockPath, "a", 0o600));
    const db = new Database(lockPath);
    try {
      db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(timeoutMs))}`);
      db.run("BEGIN EXCLUSIVE");
    } catch (err) {
      db.close();
      const code = (err as { code?: string }).code ?? "";
      if (code.startsWith("SQLITE_BUSY")) throw new Error(`store_lock_timeout: another process held ${lockPath} for ${timeoutMs} ms`);
      throw err;
    }
    return () => db.close();
  }

  /**
   * Runs reload, mutate and save as one transaction. Nothing the mutator does reaches the disk until it returns, and then
   * the whole new state lands in one rename, so a process killed at any point leaves the state from before or after it.
   */
  static mutateFile<T>(
    filePath: string,
    mutator: (store: FeatureFindingStore) => T,
    opts: { maxRetries?: number; lockTimeoutMs?: number } = {},
  ): T {
    const release = FeatureFindingStore.acquireFileLock(filePath, opts.lockTimeoutMs);
    try {
      const store = FeatureFindingStore.loadFromFile(filePath, { maxRetries: opts.maxRetries ?? 3 });
      store.inTransaction = true;
      const result = mutator(store);
      store.inTransaction = false;
      store.writeState();
      return result;
    } finally {
      release();
    }
  }

  static loadFromFile(filePath: string, opts: { maxRetries?: number } = {}): FeatureFindingStore {
    const store = new FeatureFindingStore({ filePath, maxRetries: opts.maxRetries });
    if (!existsSync(filePath)) return store;
    const text = readFileSync(filePath, "utf8");
    store.savedDigest = sha256Hex(text);
    let raw: SerializedStoreState;
    try {
      raw = JSON.parse(text) as SerializedStoreState;
    } catch {
      // The parser's own message repeats a word of the store
      throw new Error("E_USAGE the store file is not valid JSON");
    }
    if (!raw.consumerVersions && raw.claims.length + (raw.receipts ?? []).length > 0) throw new Error("E_USAGE an older gstack-evals read runs from this store file and did not keep who each result is for; move it and its .history.jsonl file away and a new one is started");
    // Who may read a result hangs on the claims alone
    const claimed = new Set(raw.claims.map(([key]) => key));
    if (raw.claims.some(([, c]) => !/^[0-9a-f]{64}$/.test(c.verdict_digest)) || (raw.receipts ?? []).some((r) => !claimed.has(r.claim_key))) throw new Error("E_USAGE the store file is damaged: a run that was read names no result");
    store.consumerEnabled = raw.consumerEnabled;
    store.outboxSeq = raw.outboxSeq;
    store.historySeq = raw.historySeq;
    store.fenceSeq = raw.fenceSeq;
    store.refSeq = raw.refSeq;
    store.maxRetries = raw.maxRetries;
    store.claims = new Map(raw.claims);
    store.latestClaimByRun = new Map(raw.latestClaimByRun);
    store.contributions = new Map(raw.contributions);
    store.findings = new Map(raw.findings);
    store.outbox = raw.outbox;
    store.quarantine = raw.quarantine;
    store.leases = new Map(raw.leases);
    store.failures = raw.failures;
    store.pendingReferences = raw.pendingReferences;
    store.lockHistory = raw.lockHistory;
    store.accessControllerRevocations = raw.accessControllerRevocations;
    store.consumerAppliedVersion = new Map(raw.consumerVersions ?? raw.consumerAppliedVersion);
    store.consumerState = new Map(raw.consumerState);
    store.localGaps = raw.localGaps;
    store.historyLog = raw.historyLog;
    store.receipts = (raw.receipts ?? []).map((r) => ({ ...r, audience_scopes: r.audience_scopes ?? [] }));
    return store;
  }

  serialize(): SerializedStoreState {
    return {
      schema_version: "1.0.0",
      consumerEnabled: this.consumerEnabled,
      outboxSeq: this.outboxSeq,
      historySeq: this.historySeq,
      fenceSeq: this.fenceSeq,
      refSeq: this.refSeq,
      maxRetries: this.maxRetries,
      claims: [...this.claims.entries()],
      latestClaimByRun: [...this.latestClaimByRun.entries()],
      contributions: [...this.contributions.entries()],
      findings: [...this.findings.entries()],
      outbox: [...this.outbox],
      quarantine: [...this.quarantine],
      leases: [...this.leases.entries()],
      failures: [...this.failures],
      pendingReferences: [...this.pendingReferences],
      lockHistory: [...this.lockHistory],
      accessControllerRevocations: [...this.accessControllerRevocations],
      consumerAppliedVersion: [...this.consumerAppliedVersion.entries()],
      consumerState: [...this.consumerState.entries()],
      localGaps: [...this.localGaps],
      historyLog: [...this.historyLog],
      receipts: [...this.receipts],
    };
  }

  private writeState(): void {
    if (!this.filePath) return;
    const tmp = this.filePath + ".tmp", state = this.serialize();
    const text = JSON.stringify(this.claims.size + this.receipts.length > 0 ? { ...state, consumerAppliedVersion: NEEDS_UPDATE, consumerVersions: state.consumerAppliedVersion } : state, null, 2) + "\n";
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.filePath);
    this.savedDigest = sha256Hex(text);
    this.syncHistoryFile();
  }

  /** Brings <store>.history.jsonl up to the saved state, including lines a killed writer left torn or never wrote. */
  private syncHistoryFile(): void {
    const path = this.filePath + ".history.jsonl";
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    let whole = text.slice(0, text.lastIndexOf("\n") + 1);
    let lastSeq = 0;
    try {
      const last = whole.trimEnd().split("\n").at(-1);
      if (last) lastSeq = (JSON.parse(last) as HistoryEntry).seq;
    } catch {
      whole = "";
    }
    const missing = this.historyLog.filter((e) => e.seq > lastSeq).map((e) => JSON.stringify(e) + "\n").join("");
    if (whole !== text) writeFileSync(path, whole + missing, { encoding: "utf8", mode: 0o600 });
    else if (missing) appendFileSync(path, missing, { encoding: "utf8", mode: 0o600 });
  }

  /**
   * Writes this copy, unless the file changed since the copy was read: writing it then would erase the newer records.
   * mutateFile reads and writes under one lock, so it never meets this.
   */
  save(): void {
    if (!this.filePath || this.inTransaction) return;
    const release = FeatureFindingStore.acquireFileLock(this.filePath);
    try {
      const onDisk = existsSync(this.filePath) ? sha256Hex(readFileSync(this.filePath, "utf8")) : null;
      if (onDisk !== this.savedDigest) throw new Error("stale_store: the store file changed after this copy was read, so nothing was saved; read it again and repeat the change");
      this.writeState();
    } finally {
      release();
    }
  }

  private appendHistory(entry: Omit<HistoryEntry, "seq">): void {
    this.historyLog.push({ seq: ++this.historySeq, ...entry });
  }

  get isSaved(): boolean {
    return this.filePath !== null;
  }

  /** Whether somebody has read from this file. From then on only processPendingRuns may, because it asks who a result is for. */
  get pendingOnly(): boolean {
    return this.isSaved && [...this.claims.values()].some((c) => c.read);
  }

  setConsumerEnabled(enabled: boolean, nowUtc: string): void {
    this.consumerEnabled = enabled;
    this.appendHistory({
      at_utc: nowUtc,
      event: enabled ? "consumer_enabled" : "consumer_disabled_rollback",
      scope: "global",
      detail: { pending_references_preserved: this.pendingReferences.filter((r) => !r.processed).length, outbox_preserved: this.outbox.length },
    });
    this.save();
  }

  /** Applies GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED: "1" switches processing off, "0" back on, anything else keeps it. */
  applyConsumerSwitch(disabled: string | undefined, nowUtc: string): void {
    if (disabled === "1" && this.consumerEnabled) this.setConsumerEnabled(false, nowUtc);
    else if (disabled === "0" && !this.consumerEnabled) this.setConsumerEnabled(true, nowUtc);
  }

  enqueuePendingReference(
    envelope: TriggerEnvelope,
    authoritativeOrder = 1,
    nowUtc: string = envelope.enqueued_at_utc,
    source: Pick<PendingReference, "runner" | "verdict_path" | "decision" | "scope_source"> = {},
  ): { ok: true; ref: PendingReference; duplicate: boolean } | { ok: false; reason: string } {
    if (envelope.is_discovery_output !== false) {
      return { ok: false, reason: "recursive_discovery_output_forbidden" };
    }
    if (!Number.isSafeInteger(authoritativeOrder)) return { ok: false, reason: "invalid_authoritative_order" };
    // A withdrawal made again after another result of its run was recorded is a new one
    const { trigger_kind } = envelope, from = trigger_kind === "invalidation" ? this.pendingReferences.findLastIndex((r) => sameRun(r.envelope, envelope) && r.envelope.trigger_kind !== "invalidation") : -1;
    const existing = this.pendingReferences.find(
      (r, i) =>
        !r.processed &&
        i > from &&
        r.envelope.producer_id === envelope.producer_id &&
        r.envelope.scope === envelope.scope &&
        r.envelope.suite === envelope.suite &&
        r.envelope.run_id === envelope.run_id &&
        r.envelope.authoritative_revision === envelope.authoritative_revision &&
        sameResult(r.envelope, envelope) &&
        r.envelope.trigger_kind === envelope.trigger_kind &&
        this.isReadable(r) === this.isReadable({ envelope, authoritative_order: authoritativeOrder, runner: source.runner }),
    );
    if (existing) {
      const decision = addedDecision(existing, source);
      if (existing.decision?.passed === true && decision?.passed === false) {
        existing.decision = decision;
        this.save();
      }
      if (!existing.runner && source.runner) {
        Object.assign(existing, { ...source, ...(decision ? { decision } : {}), ...existing, runner: source.runner });
        this.save();
      }
      return { ok: true, ref: existing, duplicate: true };
    }
    const ref: PendingReference = {
      ref_id: `ref_${++this.refSeq}`,
      envelope: { ...envelope },
      authoritative_order: authoritativeOrder,
      enqueued_at_utc: nowUtc,
      processed: false,
      processed_at_utc: null,
      ...source,
    };
    this.pendingReferences.push(ref);
    this.appendHistory({
      at_utc: nowUtc,
      event: "reference_enqueued",
      scope: envelope.scope,
      detail: {
        ref_id: ref.ref_id,
        suite: envelope.suite,
        run_id: envelope.run_id,
        authoritative_revision: envelope.authoritative_revision,
        trigger_kind: envelope.trigger_kind,
      },
    });
    this.save();
    return { ok: true, ref, duplicate: false };
  }

  /** Whether neither its own form or order, its runner's reader nor a claim keeps a waiting record from ever being read. */
  isReadable({ envelope, authoritative_order, runner }: Pick<PendingReference, "envelope" | "authoritative_order" | "runner">): boolean {
    return Number.isSafeInteger(authoritative_order) && malformedEnvelope(envelope) === null && readerAccepts(runner, envelope) && this.claimRefusal(envelope, authoritative_order) === null;
  }

  /** Whether a record still says something about its run: it was read, or it waits and can be. One that was replaced doesn't. */
  stands(r: PendingReference): boolean {
    return r.processed ? r.outcome !== "superseded" : this.isReadable(r);
  }

  /** What was decided about a record's result. The same verdict file with two decisions: a failure is never lifted by a pass, whichever listed producer recorded it. */
  decisionOf(ref: PendingReference, auth: AuthPolicy): PendingReference["decision"] {
    const { scope, suite, run_id } = ref.envelope, own = ref.decision;
    if (own?.passed !== true) return own;
    for (const r of this.pendingReferences) {
      if (r.envelope.scope !== scope || r.envelope.suite !== suite || r.envelope.run_id !== run_id || r.envelope.trigger_kind === "invalidation") continue;
      if (r.envelope.verdict_digest !== ref.envelope.verdict_digest || !validateTriggerEnvelope(r.envelope, auth).ok || !this.stands(r)) continue;
      if (this.tookBack(r)) continue;
      // One recorded later that this record would leave behind once it is read says nothing about it
      if (!r.processed && recorded(r) > recorded(ref) && this.claimRefusal(r.envelope, r.authoritative_order, ref) !== null) continue;
      // Its receipt says so too when the failure came from a record that stood before it
      const read = this.receipts.find((x) => x.ref_id === r.ref_id && x.outcome === "evaluation_failed");
      if (r.decision?.passed === false || read) return withEarlierFailure(own, r.decision?.passed === false ? r.decision.verdict : read?.eval_verdict);
    }
    return own;
  }

  /** The newest of one run's records that still stands. */
  currentRecord(records: readonly PendingReference[]): PendingReference | undefined {
    return records
      .filter((r) => this.stands(r))
      .reduce<PendingReference | undefined>((a, b) => (a && a.authoritative_order > b.authoritative_order ? a : b), undefined);
  }

  /**
   * Records a finished run from its result file. The same bytes again are a duplicate. New bytes for a run already
   * recorded are a correction that outranks the earlier result, which is closed as superseded if nothing has read it yet.
   */
  recordRun(
    envelope: TriggerEnvelope,
    nowUtc: string,
    source: Pick<PendingReference, "runner" | "verdict_path" | "decision" | "scope_source">,
  ): { ok: true; ref: PendingReference; duplicate: boolean } | { ok: false; reason: string } {
    const records = this.pendingReferences.filter((r) => r.envelope.scope === envelope.scope && r.envelope.suite === envelope.suite && r.envelope.run_id === envelope.run_id);
    // Another producer's waiting record may never be read, so it neither answers for this one nor is closed by it
    const theirs = (r: PendingReference) => !r.processed && r.envelope.producer_id !== envelope.producer_id;
    const latest = this.currentRecord(records.filter((r) => !theirs(r) && r.envelope.trigger_kind !== "invalidation")), claimed = this.latestClaimByRun.get(runIndexKey(envelope.scope, envelope.suite, envelope.run_id));
    // Its runner recording it once more doesn't bring back what somebody took back
    if (this.isWithdrawn(envelope, records, latest)) return { ok: false, reason: "result_was_withdrawn" };
    if (!claimed && records.length === 0) return this.enqueuePendingReference(envelope, 1, nowUtc, source);
    if (latest && malformedEnvelope(envelope) === null && readerAccepts(source.runner, envelope) && latest.envelope.producer_id === envelope.producer_id && sameResult(latest.envelope, envelope)) {
      const claim = this.claims.get(buildClaimKey(envelope.scope, envelope.suite, envelope.run_id, latest.envelope.authoritative_revision));
      if (latest.outcome === "evidence_expired") {
        const { authoritative_revision, trigger_kind } = latest.envelope;
        return this.enqueuePendingReference({ ...envelope, authoritative_revision, trigger_kind }, latest.authoritative_order, nowUtc, source);
      }
      // The same bytes with two decisions: a recorded failure is never lifted by a later pass
      const decision = latest.decision?.passed === false ? latest.decision : (addedDecision(latest, source) ?? latest.decision);
      // Naming the scope later opens the same result. Leaving it out later closes nothing
      const scope_source = source.scope_source === "set" ? "set" : latest.scope_source;
      const runner = latest.runner ?? source.runner, verdict_path = source.verdict_path ?? latest.verdict_path;
      const changed = !latest.processed && (latest.verdict_path !== verdict_path || latest.decision !== decision || latest.runner !== runner);
      if (changed || latest.scope_source !== scope_source) {
        Object.assign(latest, changed ? { runner, verdict_path, ...(decision ? { decision } : {}) } : {}, { scope_source });
        if (claim?.producer_id === envelope.producer_id) claim.scope_source = scope_source;
        this.save();
      }
      return { ok: true, ref: latest, duplicate: true };
    }
    let order = Math.max(claimed?.authoritative_order ?? 0, ...records.map((r) => r.authoritative_order)), revision: string;
    // A dot at the cut would make two in a row, which no revision may hold. A revision its run already has would make this another result's
    do {
      if (!Number.isSafeInteger(order + 1)) return { ok: false, reason: "invalid_authoritative_order" };
      revision = `${envelope.authoritative_revision.slice(0, 40).replace(/\.+$/, "")}.r${++order}.${envelope.verdict_digest.slice(0, 8)}`;
    } while (this.claims.has(buildClaimKey(envelope.scope, envelope.suite, envelope.run_id, revision)) || records.some((r) => r.envelope.authoritative_revision === revision));
    const res = this.enqueuePendingReference(
      { ...envelope, authoritative_revision: revision, trigger_kind: "correction" },
      order,
      nowUtc,
      source,
    );
    // A withdrawal is not a result a newer one replaces: it still has to take the older result back. Nor does a record
    // nobody can read replace anything, or one about the same verdict file, whose failure still counts
    const sameFile = (r: PendingReference) => r.envelope.verdict_digest === envelope.verdict_digest;
    const replaces = (r: PendingReference, by: PendingReference) => !r.processed && !theirs(r) && r.envelope.trigger_kind !== "invalidation" && (!this.isReadable(r) || (this.isReadable(by) && !sameFile(r)));
    if (res.ok) for (const r of records) if (replaces(r, res.ref)) this.markReferenceProcessed(r.ref_id, nowUtc, "superseded");
    return res;
  }

  /**
   * Whether somebody took this result back, and nobody has recorded it by name since. A result nobody had read has two known
   * limits: it comes back when another result was recorded after its withdrawal, and any withdrawal recorded last counts, even one that is never read.
   */
  private isWithdrawn(result: TriggerEnvelope, records: readonly PendingReference[], latest: PendingReference | undefined): boolean {
    const held = [...this.claims.values()].filter((c) => c.trigger_kind !== "invalidation" && sameRun(c, result) && sameResult(c, result));
    if (held.length > 0) return held.every((c) => c.invalidated);
    // Nobody had read it. While it still waits for its own producer it is a duplicate, and is read or taken back with that record
    if (latest && !latest.processed && latest.envelope.producer_id === result.producer_id && sameResult(latest.envelope, result)) return false;
    // Else what was recorded last answers: a withdrawal of it since the run's last new result, or this result under a revision taken back
    const results = records.filter((r) => r.envelope.trigger_kind !== "invalidation"), last = results.at(-1)?.envelope;
    const copies = ({ envelope: e }: PendingReference, i: number) => results.slice(0, i).some((r) => r.envelope.producer_id !== e.producer_id && sameResult(r.envelope, e));
    const newest = results.findLast((r, i) => !copies(r, i)), since = records.slice(newest ? records.indexOf(newest) + 1 : 0).filter((r) => r.envelope.trigger_kind === "invalidation");
    if (since.length > 0) return since.some((r) => sameResult(r.envelope, result));
    return !!last && sameResult(last, result) && this.claims.get(buildClaimKey(last.scope, last.suite, last.run_id, last.authoritative_revision))?.invalidated === true;
  }

  /** Whether somebody took back the result this record holds under its revision. */
  tookBack({ envelope: e }: PendingReference): boolean {
    const claim = this.claims.get(buildClaimKey(e.scope, e.suite, e.run_id, e.authoritative_revision));
    return claim?.invalidated === true && sameResult(claim, e);
  }

  markReferenceProcessed(refId: string, nowUtc: string, outcome: PendingReference["outcome"] = "receipt"): void {
    const ref = this.pendingReferences.find((r) => r.ref_id === refId);
    if (!ref) return;
    ref.processed = true;
    ref.processed_at_utc = nowUtc;
    ref.outcome = outcome;
    // Its claim may rank it above the order it was queued with
    if (outcome !== "superseded") ref.authoritative_order = this.claims.get(buildClaimKey(ref.envelope.scope, ref.envelope.suite, ref.envelope.run_id, ref.envelope.authoritative_revision))?.authoritative_order ?? ref.authoritative_order;
    this.save();
  }

  /** Stores the run's one receipt for this claim and analysis generation and closes the reference it came from. */
  recordReceipt(receipt: RunReceipt): void {
    const at = this.receipts.findIndex((r) => r.receipt_id === receipt.receipt_id);
    if (at >= 0) this.receipts[at] = receipt;
    else this.receipts.push(receipt);
    this.appendHistory({
      at_utc: receipt.processed_at_utc,
      event: "receipt_recorded",
      scope: receipt.scope,
      claim_key: receipt.claim_key,
      detail: { receipt_id: receipt.receipt_id, ref_id: receipt.ref_id, status: receipt.status },
    });
    this.markReferenceProcessed(receipt.ref_id, receipt.processed_at_utc, receipt.status === "evidence_expired" ? "evidence_expired" : "receipt");
  }

  isDeadLettered(claimKey: string): boolean {
    return this.failures.some((f) => f.claim_key === claimKey && !f.cleared && f.dead_letter);
  }

  clearDeadLetter(claimKey: string, nowUtc: string): number {
    let cleared = 0;
    for (const f of this.failures) {
      if (f.claim_key === claimKey && !f.cleared) {
        f.cleared = true;
        cleared += 1;
      }
    }
    if (cleared > 0) {
      this.appendHistory({
        at_utc: nowUtc,
        event: "dead_letter_cleared",
        scope: this.claims.get(claimKey)?.scope ?? "unknown",
        claim_key: claimKey,
        detail: { cleared_failures: cleared },
      });
      this.save();
    }
    return cleared;
  }

  acquireLease(
    claimKey: string,
    workerId: string,
    ttlMs: number,
    nowMs: number,
  ): { ok: true; lease: LeaseRecord } | { ok: false; reason: string } {
    if (this.isDeadLettered(claimKey)) {
      return { ok: false, reason: "claim_dead_lettered" };
    }
    const existing = this.leases.get(claimKey);
    if (existing && existing.active && existing.expires_at_ms > nowMs && existing.worker_id !== workerId) {
      return { ok: false, reason: "lease_held_by_other_worker" };
    }
    const fence_token = ++this.fenceSeq;
    const lease: LeaseRecord = {
      claim_key: claimKey,
      worker_id: workerId,
      fence_token,
      acquired_at_ms: nowMs,
      expires_at_ms: nowMs + ttlMs,
      active: true,
    };
    this.leases.set(claimKey, lease);
    this.save();
    return { ok: true, lease };
  }

  verifyFence(claimKey: string, fenceToken: number, nowMs: number): { ok: true } | { ok: false; reason: string } {
    const lease = this.leases.get(claimKey);
    if (!lease || !lease.active) return { ok: false, reason: "lease_not_active" };
    if (lease.fence_token !== fenceToken) return { ok: false, reason: "stale_fence_token" };
    if (lease.expires_at_ms <= nowMs) return { ok: false, reason: "lease_expired" };
    return { ok: true };
  }

  releaseLease(claimKey: string, fenceToken: number): boolean {
    const lease = this.leases.get(claimKey);
    if (!lease || lease.fence_token !== fenceToken) return false;
    lease.active = false;
    this.save();
    return true;
  }

  recordFailure(
    claimKey: string,
    workerId: string,
    errorCode: string,
    message: string,
    nowUtc: string,
  ): FailureRecord {
    const prior = this.failures.filter((f) => f.claim_key === claimKey && !f.cleared && f.error_code !== "LEASE_CONFLICT").length;
    const countsTowardDeadLetter = errorCode !== "LEASE_CONFLICT";
    const attempt = countsTowardDeadLetter ? prior + 1 : prior;
    const rec: FailureRecord = {
      claim_key: claimKey,
      worker_id: workerId,
      attempt,
      max_retries: this.maxRetries,
      dead_letter: countsTowardDeadLetter && attempt >= this.maxRetries,
      error_code: errorCode,
      message,
      recorded_at_utc: nowUtc,
    };
    this.failures.push(rec);
    this.appendHistory({
      at_utc: nowUtc,
      event: rec.dead_letter ? "attempt_dead_letter" : "attempt_failed",
      scope: this.claims.get(claimKey)?.scope ?? "unknown",
      claim_key: claimKey,
      detail: { attempt, max_retries: this.maxRetries, error_code: errorCode },
    });
    this.save();
    return rec;
  }

  claimRun(
    env: TriggerEnvelope,
    auth: AuthPolicy,
    nowUtc: string,
    authoritativeOrder = 1,
    scopeSource?: ScopeSource,
    pending = false,
  ): ClaimRunResult {
    if (!pending && this.pendingOnly) return { status: "rejected", reason: PENDING_ONLY };
    const v = validateTriggerEnvelope(env, auth);
    if (!v.ok) {
      const rejectedKey = `${env.scope || "invalid"}::rejected`;
      this.quarantine.push({
        claim_key: rejectedKey,
        scope: env.scope || "invalid",
        reason: v.reason,
        recorded_at_utc: nowUtc,
      });
      this.appendHistory({
        at_utc: nowUtc,
        event: "trigger_rejected",
        scope: env.scope || "invalid",
        detail: { reason: v.reason, trigger_kind: env.trigger_kind },
      });
      this.save();
      return { status: "rejected", reason: v.reason };
    }

    const rKey = runIndexKey(env.scope, env.suite, env.run_id);
    const latestForRun = this.latestClaimByRun.get(rKey);
    const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
    const existing = this.claims.get(claimKey);

    // Explicit invalidation of an already-known claim must always proceed even if a newer uncommitted revision exists
    if (env.trigger_kind === "invalidation" && existing) {
      return { status: "existing", claim_key: claimKey, superseded_claim_key: null };
    }

    const refusal = this.claimRefusal(env, authoritativeOrder);
    if (latestForRun && refusal === "stale_authoritative_revision") {
      this.appendHistory({
        at_utc: nowUtc,
        event: "stale_revision_rejected",
        scope: env.scope,
        claim_key: claimKey,
        detail: {
          incoming_order: authoritativeOrder,
          latest_order: latestForRun.authoritative_order,
          latest_claim_key: latestForRun.claim_key,
        },
      });
      this.save();
      return { status: "stale_rejected", claim_key: claimKey, reason: refusal };
    }
    if (refusal === "ambiguous_equal_order_revision_conflict") {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: refusal,
        recorded_at_utc: nowUtc,
      });
      this.save();
      return { status: "quarantined", claim_key: claimKey, reason: refusal };
    }

    if (refusal === "conflicting_evidence_digest") {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: "conflicting_evidence_digest",
        existing_digest: existing?.evidence_digest,
        conflicting_digest: env.evidence_digest,
        recorded_at_utc: nowUtc,
      });
      this.appendHistory({
        at_utc: nowUtc,
        event: "conflicting_digest_quarantined",
        scope: env.scope,
        claim_key: claimKey,
        detail: { existing_digest: existing?.evidence_digest, conflicting_digest: env.evidence_digest },
      });
      this.save();
      return { status: "quarantined", claim_key: claimKey, reason: "conflicting_evidence_digest" };
    }

    if (!existing) {
      const supersededKey = latestForRun && latestForRun.claim_key !== claimKey ? latestForRun.claim_key : null;
      const effectiveOrder = this.effectiveOrder(env, authoritativeOrder);
      this.claims.set(claimKey, {
        claim_key: claimKey,
        scope: env.scope,
        suite: env.suite,
        run_id: env.run_id,
        producer_id: env.producer_id,
        ...(scopeSource ? { scope_source: scopeSource } : {}),
        authoritative_revision: env.authoritative_revision,
        authoritative_order: effectiveOrder,
        manifest_digest: env.manifest_digest,
        evidence_digest: env.evidence_digest,
        verdict_digest: env.verdict_digest,
        trigger_kind: env.trigger_kind,
        active_generation: null,
        active_generation_order: 0,
        active_contribution_keys: [],
        invalidated: false,
        invalidation_reason: null,
        superseded_by: null,
        unknown_generations: [],
      });
      if (!latestForRun || effectiveOrder >= latestForRun.authoritative_order) {
        this.latestClaimByRun.set(rKey, { claim_key: claimKey, authoritative_order: effectiveOrder });
      }
      this.appendHistory({
        at_utc: nowUtc,
        event: "run_claimed",
        scope: env.scope,
        claim_key: claimKey,
        detail: {
          authoritative_order: authoritativeOrder,
          evidence_digest: env.evidence_digest,
          superseded_claim_key: supersededKey,
        },
      });
      this.save();
      return { status: "claimed", claim_key: claimKey, superseded_claim_key: supersededKey };
    }

    if (env.trigger_kind === "invalidation") {
      return { status: "existing", claim_key: claimKey, superseded_claim_key: null };
    }

    // Nobody has read this result yet, so its gaps and findings will be those of whoever recorded what is read now
    if (existing.read !== true) Object.assign(existing, { producer_id: env.producer_id, scope_source: scopeSource ?? "defaulted" });
    if (scopeSource === "set" && existing.producer_id === env.producer_id) existing.scope_source = "set";
    return { status: "existing", claim_key: claimKey, superseded_claim_key: null };
  }

  /** The order a new claim gets: a correction or withdrawal at the order of its run's latest claim goes above it. */
  private effectiveOrder(env: TriggerEnvelope, order: number): number {
    const latest = this.latestClaimByRun.get(runIndexKey(env.scope, env.suite, env.run_id));
    return latest && order === latest.authoritative_order && (env.trigger_kind === "correction" || env.trigger_kind === "invalidation") ? order + 1 : order;
  }

  /**
   * The run's newest claim. A withdrawal looks past results that expired unread, because it takes back what was read, and
   * past copies of the result it names, because two producers may have recorded the same one.
   */
  private newestClaim(env: TriggerEnvelope): { claim_key: string; authoritative_order: number } | undefined {
    if (env.trigger_kind !== "invalidation") return this.latestClaimByRun.get(runIndexKey(env.scope, env.suite, env.run_id));
    const read = [...this.claims.values()].filter((c) => sameRun(c, env) && c.read !== "expired").reverse().sort((a, b) => b.authoritative_order - a.authoritative_order);
    const named = (c: ClaimRecord | undefined) => !!c && !c.invalidated && sameResult(c, env);
    let at = 0;
    while (named(read[at]) && named(read[at + 1])) at += 1;
    return read[at];
  }

  /** Why a claim turns this record away, or null when it can be read. With a second record: why that one's claim would. */
  claimRefusal(env: TriggerEnvelope, order: number, after?: PendingReference): "stale_authoritative_revision" | "ambiguous_equal_order_revision_conflict" | "conflicting_evidence_digest" | null {
    const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
    const afterKey = after && buildClaimKey(env.scope, env.suite, env.run_id, after.envelope.authoritative_revision);
    const existing = afterKey === claimKey ? after?.envelope : this.claims.get(claimKey);
    const latest = after && afterKey ? { claim_key: afterKey, authoritative_order: this.claims.get(afterKey)?.authoritative_order ?? this.effectiveOrder(after.envelope, after.authoritative_order) } : this.newestClaim(env);
    if (env.trigger_kind === "invalidation" && existing) return null;
    if (latest && latest.claim_key !== claimKey) {
      if (order < latest.authoritative_order) return "stale_authoritative_revision";
      if (order === latest.authoritative_order && env.trigger_kind !== "correction" && env.trigger_kind !== "invalidation") return "ambiguous_equal_order_revision_conflict";
    }
    return !existing || sameResult(existing, env) ? null : "conflicting_evidence_digest";
  }

  commitAnalysis(params: CommitAnalysisParams): CommitAnalysisResult {
    const {
      claim_key,
      analysis_generation,
      skill_sha256,
      verdict_digest_after,
      trace_available,
      contributions,
      true_zero = true,
      auth,
      nowUtc,
      fence_token,
      nowMs,
      generation_order,
      budget_or_permission_gap,
      gap_audiences,
      pending,
    } = params;
    const emptyStatus = true_zero ? "committed_true_zero" : "committed_without_findings";

    if (!auth.available) return { ok: false, status: "failed_closed", reason: "auth_unavailable_fail_closed" };
    if (skill_sha256 !== CANONICAL_SKILL_SHA256) return { ok: false, status: "rejected", reason: "skill_sha256_mismatch" };

    const claim = this.claims.get(claim_key);
    if (!claim) return { ok: false, status: "rejected", reason: "unknown_claim" };

    if (fence_token !== undefined) {
      const fenceCheck = this.verifyFence(claim_key, fence_token, nowMs ?? Date.parse(nowUtc));
      if (!fenceCheck.ok) return { ok: false, status: "rejected", reason: fenceCheck.reason };
    }

    if (!pending && this.pendingOnly) return { ok: false, status: "rejected", reason: PENDING_ONLY };

    const rKey = runIndexKey(claim.scope, claim.suite, claim.run_id);
    const latest = this.latestClaimByRun.get(rKey);
    if (latest && latest.claim_key !== claim_key && latest.authoritative_order > claim.authoritative_order) {
      return { ok: false, status: "rejected", reason: "superseded_by_newer_authoritative_revision" };
    }

    if (verdict_digest_after !== claim.verdict_digest) {
      return { ok: false, status: "rejected", reason: "verdict_mutated_forbidden" };
    }

    if (claim.invalidated) {
      return { ok: false, status: "rejected", reason: "source_explicitly_invalidated" };
    }

    const allowedAudiences = getScopeAcl(auth, claim.scope);
    if (!allowedAudiences) return { ok: false, status: "failed_closed", reason: "scope_acl_unavailable" };

    // Guard against older-generation-finishing-last clobber BEFORE any state/gap mutation
    if (claim.active_generation !== null) {
      const incomingGenOrder = generation_order ?? claim.active_generation_order;
      const olderByExplicitOrder = generation_order !== undefined && incomingGenOrder < claim.active_generation_order;
      const olderByName = incomingGenOrder === claim.active_generation_order && compareAnalysisGeneration(analysis_generation, claim.active_generation) < 0;
      if (olderByExplicitOrder || olderByName) {
        this.appendHistory({
          at_utc: nowUtc,
          event: "ignored_stale_generation",
          scope: claim.scope,
          claim_key,
          detail: {
            incoming_generation: analysis_generation,
            active_generation: claim.active_generation,
          },
        });
        this.save();
        return { ok: true, status: "ignored_stale_generation", reason: "stale_analysis_generation_cannot_clobber_newer" };
      }
    }

    if (!trace_available) {
      claim.read = true;
      claim.unknown_generations.push(analysis_generation);
      this.appendHistory({
        at_utc: nowUtc,
        event: "unknown_trace_preserved_prior_support",
        scope: claim.scope,
        claim_key,
        detail: { analysis_generation },
      });
      this.save();
      return { ok: true, status: "unknown_trace_preserved_prior_support" };
    }

    // Validate ALL contributions and audience clearances BEFORE mutating localGaps or history
    for (const c of contributions) {
      if (c.scope !== claim.scope || !c.canonical_finding_id.startsWith(`${claim.scope}::`)) {
        return { ok: false, status: "rejected", reason: "cross_scope_merge_forbidden" };
      }
      if (c.suite !== claim.suite || c.run_id !== claim.run_id || c.authoritative_revision !== claim.authoritative_revision) {
        return { ok: false, status: "rejected", reason: "contribution_claim_mismatch" };
      }
      const cv = validateFindingContribution(c);
      if (!cv.ok) return { ok: false, status: "rejected", reason: cv.reason };
      if (c.audience_scopes.some((a) => !allowedAudiences.has(a))) {
        return { ok: false, status: "rejected", reason: "unauthorized_audience_scope" };
      }
    }
    claim.read = true;

    if (budget_or_permission_gap) {
      const cleanGap = sanitizeUntrustedText(budget_or_permission_gap, 240);
      const rawGapAudiences = gap_audiences ?? contributions.flatMap((c) => c.audience_scopes);
      const clearedGapAudiences = [...new Set(rawGapAudiences.filter((a) => allowedAudiences.has(a)))].sort();
      const alreadyGap = this.localGaps.some((g) => g.producer_id === undefined && g.claim_key === claim_key && g.reason === cleanGap);
      if (!alreadyGap) {
        this.localGaps.push({
          claim_key,
          scope: claim.scope,
          reason: cleanGap,
          at_utc: nowUtc,
          audience_scopes: clearedGapAudiences,
        });
        this.appendHistory({
          at_utc: nowUtc,
          event: "local_gap_recorded",
          scope: claim.scope,
          claim_key,
          detail: { reason: cleanGap },
        });
      }
      if (contributions.length === 0) {
        this.save();
        return { ok: true, status: "gap_recorded_local" };
      }
    }

    // Identify any superseded older revisions of the exact same (scope, suite, run_id)
    const supersededClaims: ClaimRecord[] = [];
    for (const other of this.claims.values()) {
      if (
        other.claim_key !== claim_key &&
        other.scope === claim.scope &&
        other.suite === claim.suite &&
        other.run_id === claim.run_id &&
        other.authoritative_order <= claim.authoritative_order &&
        other.active_contribution_keys.length > 0
      ) {
        supersededClaims.push(other);
      }
    }

    const affectedIds = new Set<string>();
    for (const oldKey of claim.active_contribution_keys) {
      const prev = this.contributions.get(oldKey);
      if (prev) affectedIds.add(prev.canonical_finding_id);
    }
    for (const oldClaim of supersededClaims) {
      for (const oldKey of oldClaim.active_contribution_keys) {
        const prev = this.contributions.get(oldKey);
        if (prev) affectedIds.add(prev.canonical_finding_id);
      }
    }
    for (const c of contributions) affectedIds.add(c.canonical_finding_id);

    const locks = canonicalLockOrder([...affectedIds]);
    this.lockHistory.push(locks);

    // Atomic transaction: remove ONLY prior contributions for this run (and superseded revisions of this run)
    for (const oldKey of claim.active_contribution_keys) {
      this.contributions.delete(oldKey);
    }
    for (const oldClaim of supersededClaims) {
      for (const oldKey of oldClaim.active_contribution_keys) {
        this.contributions.delete(oldKey);
      }
      oldClaim.active_contribution_keys = [];
      oldClaim.superseded_by = claim_key;
    }

    const newKeys: string[] = [];
    for (const c of contributions) {
      const k = buildContributionKey(claim_key, analysis_generation, c.canonical_finding_id);
      this.contributions.set(k, { ...c, analysis_generation });
      newKeys.push(k);
    }
    claim.active_generation = analysis_generation;
    if (generation_order !== undefined) claim.active_generation_order = generation_order;
    claim.active_contribution_keys = newKeys;

    for (const fid of locks) {
      this.recomputeFinding(fid, claim.scope, allowedAudiences, nowUtc);
    }

    this.appendHistory({
      at_utc: nowUtc,
      event: contributions.length === 0 ? emptyStatus : "committed_analysis",
      scope: claim.scope,
      claim_key,
      detail: {
        analysis_generation,
        contributions: contributions.length,
        affected_findings: locks,
        superseded_revisions: supersededClaims.map((s) => s.claim_key),
      },
    });
    for (const f of this.failures) {
      if (f.claim_key === claim_key && !f.cleared) f.cleared = true;
    }
    this.save();
    return { ok: true, status: contributions.length === 0 ? emptyStatus : "committed" };
  }

  /**
   * Keeps one eval_not_passed line per run, from its newest reading, so a summary over the store can name every eval that
   * did not pass. null means the run now passes.
   */
  noteEvalNotPassed(claimKey: string, line: string | null, audiences: string[], nowUtc: string, pending = false): void {
    const claim = this.claims.get(claimKey);
    if (!claim || (!pending && this.pendingOnly)) return;
    const held = this.localGaps.filter((g) => {
      // A line with its own producer is a manifest's, whatever it says
      const c = g.producer_id === undefined && g.reason.startsWith("eval_not_passed: ") ? this.claims.get(g.claim_key) : undefined;
      return c !== undefined && c.scope === claim.scope && c.suite === claim.suite && c.run_id === claim.run_id;
    });
    if (held.length === 0 && line === null) return;
    const readers = held.filter((g) => g.claim_key === claimKey && g.reason === line).flatMap((g) => g.audience_scopes ?? []);
    this.localGaps = this.localGaps.filter((g) => !held.includes(g));
    if (line !== null) this.localGaps.push({ claim_key: claimKey, scope: claim.scope, reason: line, at_utc: nowUtc, audience_scopes: [...new Set([...readers, ...audiences])].sort() });
    if (line !== null) claim.read = true;
    this.save();
  }

  invalidateSource(
    claimKey: string,
    reason: string,
    auth: AuthPolicy,
    nowUtc: string,
    pending = false,
  ): { ok: boolean; affected: string[]; reason?: string } {
    if (!pending && this.pendingOnly) return { ok: false, affected: [], reason: PENDING_ONLY };
    if (!auth.available) return { ok: false, affected: [], reason: "auth_unavailable_fail_closed" };
    const claim = this.claims.get(claimKey);
    if (!claim) return { ok: false, affected: [], reason: "unknown_claim" };
    const allowedAudiences = getScopeAcl(auth, claim.scope);
    if (!allowedAudiences) return { ok: false, affected: [], reason: "scope_acl_unavailable" };

    const targets: ClaimRecord[] = [claim];
    for (const other of this.claims.values()) {
      if (
        other.claim_key !== claimKey &&
        other.scope === claim.scope &&
        other.suite === claim.suite &&
        other.run_id === claim.run_id &&
        other.authoritative_order <= claim.authoritative_order
      ) {
        targets.push(other);
      }
    }

    // The same results under a later revision go with them, read or not: their runner may have recorded them again meanwhile.
    // One taken back before may have been approved again since, and a withdrawal of what nobody had read holds no result
    const gone = targets.filter((t) => !t.invalidated && t.trigger_kind !== "invalidation"), isGone = (e: RunResult) => sameRun(e, claim) && gone.some((t) => sameResult(t, e));
    targets.push(...[...this.claims.values()].filter((c) => !targets.includes(c) && isGone(c)));
    for (const r of this.pendingReferences) if (!r.processed && r.envelope.trigger_kind !== "invalidation" && isGone(r.envelope)) this.markReferenceProcessed(r.ref_id, nowUtc, "superseded");

    const affected = new Set<string>();
    for (const t of targets) {
      for (const k of t.active_contribution_keys) {
        const c = this.contributions.get(k);
        if (c) affected.add(c.canonical_finding_id);
        this.contributions.delete(k);
      }
      t.active_contribution_keys = [];
      t.invalidated = true;
      t.invalidation_reason = reason;
    }

    claim.read ??= true;

    const locks = canonicalLockOrder([...affected]);
    this.lockHistory.push(locks);
    for (const fid of locks) {
      this.recomputeFinding(fid, claim.scope, allowedAudiences, nowUtc);
    }

    this.appendHistory({
      at_utc: nowUtc,
      event: "source_invalidated",
      scope: claim.scope,
      claim_key: claimKey,
      detail: { reason, affected_findings: locks },
    });
    const back = new Set(targets.map((t) => t.claim_key));
    this.localGaps = this.localGaps.filter((g) => g.producer_id !== undefined || !g.reason.startsWith("eval_not_passed: ") || !back.has(g.claim_key));
    // Each receipt stays, for the same readers, and says no more about what was taken back
    for (const r of this.receipts) if (back.has(r.claim_key)) Object.assign(r, { status: "source_invalidated", outcome: "no_evidence", eval_state: "unknown", eval_verdict: null, evidence: "insufficient", outcome_reason: missingEvidence(null), record: null } satisfies Partial<RunReceipt>);
    this.save();
    return { ok: true, affected: locks };
  }

  /** The waiting records that say which run holds which result. What was read or expired has a claim, and one that is refused says nothing. */
  waitingRecords(scope: string, auth: AuthPolicy): PendingReference[] {
    return this.pendingReferences.filter((r) =>
      !r.processed && r.envelope.scope === scope && r.envelope.trigger_kind !== "invalidation" && validateTriggerEnvelope(r.envelope, auth).ok && this.isReadable(r));
  }

  revokeAudience(
    scope: string,
    removedAudience: string,
    auth: AuthPolicy,
    nowUtc: string,
  ): { ok: boolean; revoked_findings: string[]; cancelled_deliveries: number; reason?: string } {
    if (!auth.available) {
      return { ok: false, revoked_findings: [], cancelled_deliveries: 0, reason: "auth_unavailable_fail_closed" };
    }
    const scopeAcl = getScopeAcl(auth, scope);
    if (!scopeAcl) {
      return { ok: false, revoked_findings: [], cancelled_deliveries: 0, reason: "scope_acl_unavailable" };
    }
    const effectiveAllowed = new Set([...scopeAcl].filter((a) => a !== removedAudience));

    const affectedSet = new Set<string>();
    for (const f of this.findings.values()) {
      if (f.scope === scope && f.audiences.includes(removedAudience)) {
        affectedSet.add(f.canonical_finding_id);
      }
    }
    for (const c of this.contributions.values()) {
      if (c.scope === scope && c.audience_scopes.includes(removedAudience)) {
        c.audience_scopes = c.audience_scopes.filter((a) => a !== removedAudience);
        affectedSet.add(c.canonical_finding_id);
      }
    }
    const locks = canonicalLockOrder([...affectedSet]);
    this.lockHistory.push(locks);

    let cancelled = 0;
    for (const ob of this.outbox) {
      if (ob.scope === scope && ob.audience === removedAudience && ob.event_kind !== "content_free_revocation" && !ob.cancelled) {
        ob.cancelled = true;
        cancelled += 1;
      }
    }

    // Evict all cached consumer views for removedAudience in this scope even if finding audiences previously narrowed
    const scopePrefix = `${removedAudience}::${scope}::`;
    for (const key of [...this.consumerState.keys()]) {
      if (key.startsWith(scopePrefix)) {
        this.consumerState.delete(key);
      }
    }
    for (const fid of locks) {
      this.consumerState.delete(`${removedAudience}::${fid}`);
    }
    for (const r of this.receipts) {
      if (r.scope === scope) for (const item of [r, ...(r.record?.findings ?? [])]) item.audience_scopes = item.audience_scopes.filter((a) => a !== removedAudience);
    }
    for (const g of this.localGaps) {
      if (g.scope === scope && Array.isArray(g.audience_scopes)) {
        g.audience_scopes = g.audience_scopes.filter((a) => a !== removedAudience);
      }
    }

    for (const fid of locks) {
      this.accessControllerRevocations.push({
        scope,
        finding_id: fid,
        audience: removedAudience,
        content_free: true,
        at_utc: nowUtc,
      });
      this.recomputeFinding(fid, scope, effectiveAllowed, nowUtc);
    }

    this.appendHistory({
      at_utc: nowUtc,
      event: "audience_revoked",
      scope,
      detail: { removed_audience: removedAudience, revoked_findings: locks, cancelled_deliveries: cancelled },
    });
    this.save();
    return { ok: true, revoked_findings: locks, cancelled_deliveries: cancelled };
  }

  private recomputeFinding(
    findingId: string,
    scope: string,
    allowedAudiences: ReadonlySet<string>,
    nowUtc: string,
  ): void {
    const surviving: Array<[string, FindingContribution]> = [];
    for (const [k, c] of this.contributions.entries()) {
      if (c.canonical_finding_id === findingId && c.scope === scope) {
        surviving.push([k, c]);
      }
    }
    const prev = this.findings.get(findingId);

    if (surviving.length === 0) {
      if (!prev || prev.state === "retracted") return;
      const nextVersion = prev.version + 1;
      const nextFieldVersions = {
        ...prev.delivered_fields_version,
        state: (prev.delivered_fields_version.state ?? 0) + 1,
        support_count: (prev.delivered_fields_version.support_count ?? 0) + 1,
      };
      const survivingAudiences = prev.audiences.filter((a) => allowedAudiences.has(a));
      const droppedAudiences = prev.audiences.filter((a) => !allowedAudiences.has(a));
      const retracted: CanonicalFindingState = {
        ...prev,
        audiences: survivingAudiences,
        version: nextVersion,
        state: "retracted",
        support_count: 0,
        supporting_keys: [],
        delivered_fields_version: nextFieldVersions,
        material_digest: sha256Hex(`retracted:${findingId}:${nextVersion}`),
        retracted_at_utc: nowUtc,
      };
      this.findings.set(findingId, retracted);
      for (const dropped of droppedAudiences) {
        for (const ob of this.outbox) {
          if (
            ob.scope === scope &&
            ob.canonical_finding_id === findingId &&
            ob.audience === dropped &&
            ob.event_kind !== "content_free_revocation" &&
            !ob.cancelled
          ) {
            ob.cancelled = true;
          }
        }
        this.consumerState.delete(`${dropped}::${findingId}`);
        const alreadyRevoked = this.accessControllerRevocations.some(
          (r) => r.scope === scope && r.finding_id === findingId && r.audience === dropped && r.at_utc === nowUtc,
        );
        if (!alreadyRevoked) {
          this.accessControllerRevocations.push({
            scope,
            finding_id: findingId,
            audience: dropped,
            content_free: true,
            at_utc: nowUtc,
          });
        }
      }
      for (const aud of survivingAudiences) {
        this.outbox.push({
          outbox_id: `ob_${++this.outboxSeq}`,
          canonical_finding_id: findingId,
          scope,
          finding_version: nextVersion,
          audience: aud,
          event_kind: "tombstone",
          delivered_fields_version: { ...nextFieldVersions },
          payload_hash: null,
          created_at_utc: nowUtc,
        });
      }
      return;
    }

    const kindRank = { urgent_harm: 0, defect: 1, opportunity: 2 } as const;
    surviving.sort(([ka, ca], [kb, cb]) => {
      const d = kindRank[ca.kind] - kindRank[cb.kind];
      if (d !== 0) return d;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const anyUncertain = surviving.some(([, c]) => c.uncertain_match === true);
    let commonAudienceSet: Set<string> | null = null;
    for (const [, c] of surviving) {
      const cleared = new Set(c.audience_scopes.filter((a) => allowedAudiences.has(a)));
      if (commonAudienceSet === null) {
        commonAudienceSet = cleared;
      } else {
        const prevAudiences: string[] = [...commonAudienceSet];
        commonAudienceSet = new Set(prevAudiences.filter((a) => cleared.has(a)));
      }
    }
    const audiences = [...(commonAudienceSet ?? [])].sort();
    const supportingKeys = surviving.map(([k]) => k).sort();
    const first = surviving[0]![1];
    // One suite's result recorded under two run names is one piece of evidence
    const results = new Set(surviving.map(([k, c]) => `${c.suite}|${this.claims.get(k.slice(0, k.indexOf("::gen=")))?.verdict_digest ?? k}`)).size;
    const mergedAlternatives = [...new Set(surviving.flatMap(([, c]) => c.alternatives))].sort();
    const mergedPins = [...new Set(surviving.flatMap(([, c]) => c.affected_pins))].sort();
    const mergedPointers = [...new Set(surviving.flatMap(([, c]) => c.safe_source_pointers))].sort();
    const summaryFields: Record<string, string> = {
      kind: first.kind,
      status: first.status,
      expected: first.expected,
      observed: first.observed,
      proposed_change: first.proposed_change,
      falsifying_control: first.falsifying_control,
      synthetic_disproof: first.synthetic_disproof ?? "",
      red_green_regression: first.red_green_regression ?? "",
      alternatives: canonicalJson(mergedAlternatives),
      affected_pins: canonicalJson(mergedPins),
      safe_source_pointers: canonicalJson(mergedPointers),
      owner: first.owner,
      next_decision: first.next_decision,
      support_count: String(results),
      state: anyUncertain ? "triage" : "active",
    };
    const contributionDigests = surviving.map(([k, c]) => ({ k, h: sha256Hex(canonicalJson(c)) }));
    const materialDigest = sha256Hex(JSON.stringify({ supportingKeys, audiences, summaryFields, contributionDigests }));

    if (prev && prev.material_digest === materialDigest) {
      return;
    }

    const nextVersion = (prev?.version ?? 0) + 1;
    const fieldVersions: Record<string, number> = { ...(prev?.delivered_fields_version ?? {}) };
    for (const [fk, fv] of Object.entries(summaryFields)) {
      if (!prev || prev.summary_fields[fk] !== fv) {
        fieldVersions[fk] = (fieldVersions[fk] ?? 0) + 1;
      }
    }

    const nextState: CanonicalFindingState = {
      canonical_finding_id: findingId,
      scope,
      version: nextVersion,
      state: anyUncertain ? "triage" : "active",
      support_count: results,
      supporting_keys: supportingKeys,
      audiences,
      delivered_fields_version: fieldVersions,
      material_digest: materialDigest,
      retracted_at_utc: null,
      summary_fields: summaryFields,
    };
    this.findings.set(findingId, nextState);

    if (prev) {
      const droppedAudiences = prev.audiences.filter((a) => !audiences.includes(a));
      for (const dropped of droppedAudiences) {
        for (const ob of this.outbox) {
          if (
            ob.scope === scope &&
            ob.canonical_finding_id === findingId &&
            ob.audience === dropped &&
            ob.event_kind !== "content_free_revocation" &&
            !ob.cancelled
          ) {
            ob.cancelled = true;
          }
        }
        this.consumerState.delete(`${dropped}::${findingId}`);
        const alreadyRevoked = this.accessControllerRevocations.some(
          (r) => r.scope === scope && r.finding_id === findingId && r.audience === dropped && r.at_utc === nowUtc,
        );
        if (!alreadyRevoked) {
          this.accessControllerRevocations.push({
            scope,
            finding_id: findingId,
            audience: dropped,
            content_free: true,
            at_utc: nowUtc,
          });
        }
      }
    }

    for (const aud of audiences) {
      this.outbox.push({
        outbox_id: `ob_${++this.outboxSeq}`,
        canonical_finding_id: findingId,
        scope,
        finding_version: nextVersion,
        audience: aud,
        event_kind: "upsert",
        delivered_fields_version: { ...fieldVersions },
        payload_hash: materialDigest,
        created_at_utc: nowUtc,
      });
    }
  }

  applyOutboxRecord(
    rec: OutboxDeliveryRecord,
  ): "applied" | "ignored_stale_or_duplicate" | "ignored_cancelled" | "consumer_disabled" {
    if (!this.consumerEnabled) return "consumer_disabled";
    if (rec.cancelled) return "ignored_cancelled";
    const authoritative = this.outbox.find((o) => o.outbox_id === rec.outbox_id);
    if (!authoritative || authoritative.cancelled) return "ignored_cancelled";
    if (rec.event_kind === "upsert") {
      const finding = this.findings.get(rec.canonical_finding_id);
      if (!finding || !finding.audiences.includes(rec.audience)) return "ignored_cancelled";
    }
    const key = `${rec.audience}::${rec.canonical_finding_id}`;
    const last = this.consumerAppliedVersion.get(key) ?? 0;
    if (rec.finding_version <= last) return "ignored_stale_or_duplicate";
    this.consumerAppliedVersion.set(key, rec.finding_version);
    this.consumerState.set(key, {
      version: rec.finding_version,
      kind: rec.event_kind,
      finding_id: rec.canonical_finding_id,
    });
    this.save();
    return "applied";
  }

  drainOutboxForConsumer(): { applied: number; skipped: number; disabled: boolean } {
    if (!this.consumerEnabled) return { applied: 0, skipped: this.outbox.length, disabled: true };
    let applied = 0;
    let skipped = 0;
    for (const rec of this.outbox) {
      const r = this.applyOutboxRecord(rec);
      if (r === "applied") applied += 1;
      else skipped += 1;
    }
    return { applied, skipped, disabled: false };
  }
}
