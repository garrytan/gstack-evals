// Copyright (c) 2026 Garry Tan. MIT License.
// What one reader may see in a store, and how much of it. feature-finding:run and feature-finding:weekly print and save
// nothing else.

import { claimKeyRun, getScopeAcl, isNamedScope, type AuthPolicy, type CanonicalFindingState, type LocalGapRecord, type PendingReference, type RunReceipt, type RunStanding, type ScopeSource, type TriggerEnvelope } from "./contract.ts";
import type { ProcessRunResult } from "./adapter.ts";
import { EVAL_STATES, RUNNERS } from "./outcome.ts";
import type { FeatureFindingStore } from "./store.ts";

export interface Reader {
  scope: string;
  /** Everyone the output is for. A reader sees only what all of them may see. */
  audiences: readonly string[];
  auth: AuthPolicy;
}

/** Why the policy gives this reader nothing at all, or null. */
export function readerRefusal({ scope, audiences, auth }: Reader): string | null {
  const acl = isNamedScope(scope) ? getScopeAcl(auth, scope) : null;
  if (!acl) return "scope_acl_unavailable";
  return audiences.length === 0 || audiences.some((a) => !acl.has(a)) ? "unauthorized_audience_scope" : null;
}

export type HiddenBy = "producer" | "audience";
/** "outline" is a run nobody named a scope for: its fixed words and counts, and no name or text from the run. */
export type Access = "details" | "outline" | HiddenBy;
export const isHidden = (a: Access): a is HiddenBy => a === "producer" || a === "audience";

export const WITHHELD = "withheld";
export const DETAILS_WITHHELD =
  "details_withheld: no scope was set for this run, so its ID, names, reasons and paths are left out; its owner can read them in the run's result file, whose path the store on the machine that ran the eval keeps under this ref_id";

export interface ReaderView {
  receipt(r: RunReceipt): Access;
  /** A result nobody has read yet, so only the run's limits and an earlier receipt say who it is for. */
  unread(ref: Pick<PendingReference, "envelope" | "scope_source">): Access;
  gap(g: LocalGapRecord): Access;
  /** What a finding rests on: hidden if any part is, and details only from the parts whose scope was set. */
  finding(f: CanonicalFindingState): { access: Access; status: string; proposed_change: string; owner: string };
  /** Who this result's receipt is for: whoever the policy and the run's limits still clear among its first readers, else this reader. */
  receiptAudiences(envelope: TriggerEnvelope): string[];
}

export function readerView(store: FeatureFindingStore, reader: Reader): ReaderView {
  const { scope, audiences, auth } = reader;
  const refused = readerRefusal(reader) !== null;
  const covers = (written: readonly string[]) => audiences.every((a) => written.includes(a));
  const refs = new Map(store.pendingReferences.map((r) => [r.ref_id, r]));
  // Who each run, and each result file, was first read for. The history says which results a claim's receipts were made
  // from: a withdrawal's receipt replaces the one it takes back, and a refused result under the same claim never had one.
  const runReaders = new Map<string, readonly string[]>(), resultReaders = new Map<string, readonly string[]>(), readFrom = new Map<string, string[]>();
  const receipts = new Map(store.receipts.filter((r) => r.scope === scope).map((r) => [r.receipt_id, r]));
  for (const r of receipts.values()) if (!runReaders.has(r.run_id)) runReaders.set(r.run_id, r.audience_scopes);
  for (const { event, detail } of store.historyLog) {
    const r = event === "receipt_recorded" ? receipts.get(detail.receipt_id as string) : undefined, read = refs.get(detail.ref_id as string)?.envelope;
    if (!r || !read || read.trigger_kind === "invalidation") continue;
    readFrom.set(r.claim_key, [...(readFrom.get(r.claim_key) ?? []), read.verdict_digest]);
    if (!resultReaders.has(read.verdict_digest)) resultReaders.set(read.verdict_digest, r.audience_scopes);
  }
  // The same result under another name stays with the readers of the first, and so does a result waiting to be read for a
  // run that has readers. One can settle the next, so this repeats until nothing changes.
  for (let settled = false; !settled; ) {
    settled = true;
    for (const { envelope: e } of store.pendingReferences) {
      if (e.scope !== scope || e.trigger_kind === "invalidation") continue;
      const run = runReaders.get(e.run_id), result = resultReaders.get(e.verdict_digest);
      if ((run === undefined) === (result === undefined)) continue;
      if (run) resultReaders.set(e.verdict_digest, run);
      else runReaders.set(e.run_id, result!);
      settled = false;
    }
  }
  const index = store.resultIndex(scope);
  // A withdrawal shows nothing of the result it names, and must reach the run whatever that result was
  const resultOf = (x: Pick<TriggerEnvelope, "trigger_kind" | "verdict_digest">) => (x.trigger_kind === "invalidation" ? [] : [x.verdict_digest]);
  const claimOf = new Map([...store.claims.values()].flatMap((c) => c.active_contribution_keys.map((k) => [k, c] as const)));

  // The one rule: the policy lists the producer today, the run is not limited to other readers, and its first receipt, the
  // results the item was made from and the item itself were written for this reader. Whoever recorded the run then
  // decides, by naming a scope or not, whether its details are shown.
  const access = (item: { scope: string; run_id: string | null }, results: readonly string[], producer: string | undefined, source: ScopeSource | undefined, writtenFor: readonly string[]): Access => {
    if (refused || item.scope !== scope) return "audience";
    if (producer === undefined || !auth.allowedProducers.has(producer)) return "producer";
    const run = item.run_id;
    // A line whose run can't be told may belong to a limited one
    if (run === null || !covers(store.runLimit(scope, run, index) ?? audiences) || ![runReaders.get(run), ...results.map((d) => resultReaders.get(d)), writtenFor].every((l) => covers(l ?? audiences))) return "audience";
    return source === "set" ? "details" : "outline";
  };
  return {
    receipt(r) {
      const ref = refs.get(r.ref_id);
      return access(r, readFrom.get(r.claim_key) ?? [], ref?.envelope.producer_id, ref?.scope_source, r.audience_scopes);
    },
    unread: ({ envelope, scope_source }) => access(envelope, resultOf(envelope), envelope.producer_id, scope_source, audiences),
    gap(g) {
      const claim = store.claims.get(g.claim_key), run_id = claimKeyRun(g.claim_key);
      return access({ scope: g.scope, run_id }, claim ? resultOf(claim) : index.results(run_id ?? ""), g.producer_id ?? claim?.producer_id, g.scope_source ?? claim?.scope_source, g.audience_scopes ?? []);
    },
    finding(f) {
      const parts = f.supporting_keys.map((k) => {
        const c = store.contributions.get(k), claim = claimOf.get(k);
        return { c, access: c ? access(c, claim ? resultOf(claim) : [], claim?.producer_id, claim?.scope_source, c.audience_scopes) : ("audience" as const) };
      });
      const all = parts.map((p) => p.access), hidden = all.find((a) => a === "producer") ?? all.find((a) => a === "audience");
      const open = parts.find((p) => p.access === "details")?.c;
      const from = hidden || !open ? {} : all.includes("outline") ? open : f.summary_fields;
      return { access: hidden ?? (open ? "details" : "outline"), status: from.status ?? f.summary_fields.status ?? "unknown", proposed_change: from.proposed_change ?? "", owner: from.owner ?? WITHHELD };
    },
    receiptAudiences(envelope) {
      const acl = getScopeAcl(auth, scope), lists = [runReaders.get(envelope.run_id), ...resultOf(envelope).map((d) => resultReaders.get(d)), store.runLimit(scope, envelope.run_id, index)];
      return (lists[0] ?? audiences).filter((a) => acl?.has(a) && lists.every((l) => l?.includes(a) ?? true));
    },
  };
}

/** A verdict word or a runner's name is text from the run unless it is one this repository writes. */
const fixedWord = (word: string | null | undefined): string | null => (word && Object.hasOwn(EVAL_STATES, word) ? word : null);
const fixedRunner = (runner: string): string => (RUNNERS.includes(runner) ? runner : "unknown-runner");

/** The five fields every run is shown with. An outline has no reason and says why. */
export function shownStanding(r: RunStanding, access: Access) {
  const { outcome, eval_state, eval_verdict, evidence, outcome_reason } = r;
  return access === "details" ? { outcome, eval_state, eval_verdict, evidence, outcome_reason } : { outcome, eval_state, eval_verdict: fixedWord(eval_verdict), evidence, outcome_reason: null, details_withheld: DETAILS_WITHHELD };
}

export function shownRun(run: { run_id: string; runner: string }, access: Access): { run_id: string; runner: string } {
  return access === "details" ? { run_id: run.run_id, runner: run.runner } : { run_id: WITHHELD, runner: fixedRunner(run.runner) };
}

const counted = (record: RunReceipt["record"] | undefined) => ({ record: null, coverage: record?.coverage ?? null, finding_kinds: (record?.findings ?? []).map((f) => f.kind) });

export function shownReceipt(r: RunReceipt, access: Access): RunReceipt {
  if (access === "details") return { ...r, scope_source: "set" };
  const { receipt_id, ref_id, scope, audience_scopes, analysis_generation, status, recorded_at_utc, processed_at_utc } = r;
  return {
    ...shownStanding(r, access),
    receipt_id,
    ref_id,
    ...shownRun(r, access),
    scope,
    scope_source: "defaulted",
    audience_scopes,
    authoritative_revision: WITHHELD,
    claim_key: WITHHELD,
    analysis_generation,
    status,
    recorded_at_utc,
    processed_at_utc,
    ...counted(r.record),
  };
}

/** A reason is shown when it is a code. A sentence can quote the run. */
export const shownReason = (reason: string, access: Access, fixed: readonly string[] = []): string =>
  access === "details" || /^[a-z_]+$/.test(reason) || fixed.includes(reason) ? reason : "its details are withheld";

/** The result of a direct read, where naming --scope is what names the run's scope. A refused skill file says nothing about the run. */
export function shownResult(res: ProcessRunResult, scope: string, scope_source: ScopeSource): Record<string, unknown> {
  if (scope_source === "set") return { ...res, scope, scope_source };
  const { outcome, eval_state, eval_verdict, evidence, ok, status, reason, skill_pin, analysis_generation, record } = res;
  return {
    ...(outcome && eval_state && evidence ? shownStanding({ outcome, eval_state, eval_verdict: eval_verdict ?? null, evidence, outcome_reason: null }, "outline") : { details_withheld: DETAILS_WITHHELD }),
    ok,
    status,
    ...(reason ? { reason: skill_pin?.ok === false ? reason : shownReason(reason, "outline") } : {}),
    scope,
    scope_source,
    skill_pin,
    analysis_generation,
    ...counted(record),
  };
}
