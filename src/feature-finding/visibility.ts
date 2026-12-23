// Copyright (c) 2026 Garry Tan. MIT License.
// What one reader may see in a store, and how much of it. feature-finding:run and feature-finding:weekly print and save
// nothing else.

import { getScopeAcl, isNamedScope, type AuthPolicy, type CanonicalFindingState, type LocalGapRecord, type PendingReference, type RunReceipt, type RunStanding, type ScopeSource, type SuiteId, type TriggerEnvelope } from "./contract.ts";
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
  /** A result nobody has read yet, so only what was written about its run or its result says who it is for. */
  unread(ref: Pick<PendingReference, "envelope" | "scope_source">): Access;
  gap(g: LocalGapRecord): Access;
  /** What a finding rests on: hidden if any part is, and details only from the parts whose scope was set. */
  finding(f: CanonicalFindingState): { access: Access; status: string; proposed_change: string; owner: string };
  /** Who this result's receipt is for: whoever the policy still clears in its group, else this reader. */
  receiptAudiences(envelope: TriggerEnvelope): string[];
}

/**
 * Who a run and its results are for: everyone each receipt about them so far was written for, or undefined while there is
 * none. Runs that hold the same result share one group, so it doesn't matter under which name or revision, or in which
 * order, anything is read, corrected or withdrawn. A reading without a receipt doesn't say who it was for, so it is for nobody.
 */
function readerGroups(store: FeatureFindingStore, scope: string, auth: AuthPolicy) {
  const above = new Map<string, string>(), groups = new Map<string, readonly string[]>();
  const top = (key: string): string => {
    while (above.has(key)) key = above.get(key)!;
    return key;
  };
  // Two suites may use one run ID, so a run is named by both
  const runKey = (r: { suite: string; run_id: string }) => top(`run ${r.suite}::${r.run_id}`);
  const refs = new Map(store.pendingReferences.map((r) => [r.ref_id, r.envelope]));
  for (const r of [...store.standingRecords(scope, auth).map((r) => r.envelope), ...[...store.claims.values()].filter((c) => c.scope === scope)]) {
    const [a, b] = [runKey(r), top(`result ${r.verdict_digest}`)];
    if (a !== b) above.set(a, b);
  }
  const written = (key: string, to: readonly string[]) => groups.set(key, groups.get(key)?.filter((a) => to.includes(a)) ?? to);
  const receipts = store.receipts.filter((r) => r.scope === scope), receipted = new Set(receipts.map((r) => r.claim_key));
  for (const r of receipts) {
    const run = refs.get(r.ref_id) ?? store.claims.get(r.claim_key);
    if (run) written(runKey(run), r.audience_scopes);
  }
  for (const c of store.claims.values()) if (c.scope === scope && c.read && !receipted.has(c.claim_key)) written(runKey(c), []);

  return (e: Pick<TriggerEnvelope, "suite" | "run_id" | "verdict_digest">): readonly string[] | undefined => {
    const [run, result] = [groups.get(runKey(e)), groups.get(top(`result ${e.verdict_digest}`))];
    return run && result ? run.filter((a) => result.includes(a)) : (run ?? result);
  };
}

export function readerView(store: FeatureFindingStore, reader: Reader): ReaderView {
  const { scope, audiences, auth } = reader;
  const refused = readerRefusal(reader) !== null;
  const covers = (written: readonly string[]) => audiences.every((a) => written.includes(a));
  const groupOf = readerGroups(store, scope, auth);
  const refs = new Map(store.pendingReferences.map((r) => [r.ref_id, r]));
  const claimOf = new Map([...store.claims.values()].flatMap((c) => c.active_contribution_keys.map((k) => [k, c] as const)));

  // The one rule: the policy lists the producer today, and the item was written for this reader. What nobody has read is
  // for its group. Whoever recorded the run then decides, by naming a scope or not, whether its details are shown.
  const access = (item: { scope: string }, producer: string | undefined, source: ScopeSource | undefined, writtenFor: readonly string[]): Access => {
    if (refused || item.scope !== scope) return "audience";
    if (producer === undefined || !auth.allowedProducers.has(producer)) return "producer";
    if (!covers(writtenFor)) return "audience";
    return source === "set" ? "details" : "outline";
  };
  return {
    receipt(r) {
      const ref = refs.get(r.ref_id);
      return access(r, ref?.envelope.producer_id, ref?.scope_source, r.audience_scopes);
    },
    unread: ({ envelope: e, scope_source }) => access(e, e.producer_id, scope_source, groupOf(e) ?? audiences),
    gap(g) {
      const claim = store.claims.get(g.claim_key);
      // A saved store takes no manifest that names readers, so if one of its lines does, nobody knows if that still holds
      if (store.isSaved && g.producer_id !== undefined) return "audience";
      const [, , suite, run_id] = g.claim_key.split("::") as [string, string, SuiteId, string];
      // A manifest names readers without knowing who the run was read for
      const readers = g.producer_id === undefined ? undefined : groupOf({ suite, run_id, verdict_digest: "" });
      return access(g, g.producer_id ?? claim?.producer_id, g.scope_source ?? claim?.scope_source, (g.audience_scopes ?? []).filter((a) => readers?.includes(a) ?? true));
    },
    finding(f) {
      const parts = f.supporting_keys.map((k) => {
        const c = store.contributions.get(k), claim = claimOf.get(k);
        return { c, access: c ? access(c, claim?.producer_id, claim?.scope_source, c.audience_scopes) : ("audience" as const) };
      });
      const all = parts.map((p) => p.access), hidden = all.find((a) => a === "producer") ?? all.find((a) => a === "audience");
      const open = parts.find((p) => p.access === "details")?.c;
      const from = hidden || !open ? {} : all.includes("outline") ? open : f.summary_fields;
      return { access: hidden ?? (open ? "details" : "outline"), status: from.status ?? f.summary_fields.status ?? "unknown", proposed_change: from.proposed_change ?? "", owner: from.owner ?? WITHHELD };
    },
    receiptAudiences(e) {
      const acl = getScopeAcl(auth, scope);
      return (groupOf(e) ?? audiences).filter((a) => acl?.has(a));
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
