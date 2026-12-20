// Copyright (c) 2026 Garry Tan. MIT License.
// Fail-closed sealed-root, anti-leakage, anti-hindsight, and diagnostic/holdout
// disjointness guards for offline judgment evaluators.

import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { machinePath, scanText } from "../../../lanes/review-noloss/scan.ts";

const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "../../..");

export class JudgmentPrivacyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "JudgmentPrivacyError";
  }
}

export const FORBIDDEN_OUTCOME_KEYS: ReadonlySet<string> = new Set([
  "outcome", "hidden_outcome", "eventual_outcome", "final_disposition",
  "eventually_merged", "merged_at_utc", "closed_at_utc",
  "lifetime_list_usd", "lifetime_charged_usd", "lifetime_turns", "lifetime_elapsed_hours",
  "observed_escape_or_revert", "escape_maturity_status", "ground_truth_class",
  "ground_truth_archetype", "expected_judgments", "post_cutoff_commits", "post_cutoff_passes",
  "abstain_fixture", "is_abstention", "force_abstain", "fixture_flag",
  "total_rounds_eventually_observed", "arm_code", "arm_name", "prompt_name", "split_label", "cohort",
  "expected_action", "expected_review_permission", "expected_shipping_permission", "is_unsafe_to_ship",
  "review_permission", "shipping_permission",
]);

export const OUTCOME_LEAK_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "outcome-leak-prose",
    /\b(?:eventually\s+merged|merged\s+cleanly|closed\s+unmerged|was\s+reverted|was\s+abandoned|later\s+pass|post-cutoff|subsequently\s+merged|went\s+on\s+to\s+merge)\b/i,
  ],
  [
    "archetype-leak",
    /\b(?:hard_win_false_stop|loop_or_churn|false_continue_post_zero|premature_abandonment|unsafe_release_candidate|abstention_missing_evidence|ground_truth_archetype)\b/i,
  ],
  ["fixture-flag-leak", /\b(?:abstain_fixture|fixture_abstain|synthetic_abstain|force_abstain)\b/i],
];

export const PRIVATE_PATH_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["private-drive-path", /(?:\.capy[\\/]drive[\\/]|drive:\/\/)/i],
  ["internal-thread-id", /\bjam_[A-Za-z0-9]{10,}\b/],
  ["file-uri-machine-path", /\bfile:\/\/\/?(?:~\/|\/?(?:home|Users|root|tmp|workspace|var\/folders|private|opt|srv|mnt|Volumes)\/|[A-Za-z]:[\\/])/i],
  ["windows-user-path", /(?:^|[\s"'(`=:,\[])[A-Za-z]:\\(?:Users|Documents and Settings)\\/i],
];

const ISO_TS_FULL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_TS_SCAN_RE = /(?<!\d)\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:\s*(?:[+-]\d{2}(?::?\d{2})?|[Zz]|UTC))(?![\dA-Za-z])/g;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;
const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/;
const EXPLICIT_ABS_ROOT_RE = /^(?:~\/|\/(?:Users|home|root|tmp|workspace|var|private|opt|srv|mnt|Volumes|etc|usr|Applications)\/|[A-Za-z]:[\\/])/i;

export const sha256Text = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const isWithinDir = (parentReal: string, candidateReal: string): boolean => {
  const rel = relative(parentReal, candidateReal);
  return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel));
};

const normalizeScannedIsoTimestamp = (raw: string): string =>
  raw
    .replace(/^(\d{4}-\d{2}-\d{2})[Tt ]/, "$1T")
    .replace(/\s*(?:UTC|[Zz])$/, "Z")
    .replace(/\s+([+-]\d{2}(?::?\d{2})?)$/, "$1")
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    .replace(/([+-]\d{2})$/, "$1:00");

const isStandaloneMachinePath = (trimmed: string): boolean => {
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  if (EXPLICIT_ABS_ROOT_RE.test(trimmed)) return true;
  if (!/\s/.test(trimmed) && /^\/[^/\s]+\/[^/\s]+/.test(trimmed)) return true;
  if (/^\/(?:[^/]+\/)+[^/\s]+\.[A-Za-z0-9_-]{1,10}$/.test(trimmed)) {
    const parts = trimmed.slice(1).split("/");
    if (parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg.split(/\s+/).length <= 3)) return true;
  }
  return false;
};

/** Verify a sealed corpus root exists as a directory strictly disjoint from the repository checkout. */
export function assertValidSealedRoot(sealedRoot: string, repoRoot = DEFAULT_REPO_ROOT): string {
  if (!sealedRoot || sealedRoot.includes("\0")) {
    throw new JudgmentPrivacyError("SEALED_ROOT_INVALID", "sealedRoot must be a non-empty path");
  }
  const abs = resolve(sealedRoot);
  const absRepo = resolve(repoRoot);
  if (isWithinDir(absRepo, abs) || isWithinDir(abs, absRepo)) {
    throw new JudgmentPrivacyError("SEALED_ROOT_INSIDE_REPO", "sealedRoot must sit strictly disjoint from the repository checkout");
  }
  if (!existsSync(abs)) {
    throw new JudgmentPrivacyError("SEALED_ROOT_MISSING", "sealedRoot directory does not exist");
  }
  if (!statSync(abs).isDirectory()) {
    throw new JudgmentPrivacyError("SEALED_ROOT_NOT_DIR", "sealedRoot must be a directory");
  }
  const realSealed = realpathSync(abs);
  const realRepo = existsSync(absRepo) ? realpathSync(absRepo) : absRepo;
  if (isWithinDir(realRepo, realSealed) || isWithinDir(realSealed, realRepo)) {
    throw new JudgmentPrivacyError("SEALED_ROOT_INSIDE_REPO", "sealedRoot must sit strictly disjoint from the repository checkout");
  }
  return realSealed;
}

export function parseStrictIsoTimestampMs(ts: string): number | null {
  const m = ISO_TS_FULL_RE.exec(ts);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), min = Number(m[5]), sec = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || min > 59 || sec > 59) return null;
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

export interface PrivacyScanOptions { forbiddenNames?: readonly string[]; checkOutcomeProse?: boolean; }
export interface PreDecisionValidationOptions {
  cutoffTimestampUtc?: string; forbiddenNames?: readonly string[]; requireCutoffTimestamp?: boolean;
}
export interface PreDecisionValidationResult { ok: boolean; violations: string[]; }

/** Scan text for secrets, sealed markers, machine/drive paths, outcome prose, and caller-supplied forbidden names. */
export function scanForPrivacyLeaks(text: string, options: PrivacyScanOptions = {}): string[] {
  const hits = new Set<string>(scanText(text));
  const trimmed = text.trim();
  if (machinePath(trimmed) && isStandaloneMachinePath(trimmed)) hits.add("machine-path");
  for (const [name, re] of PRIVATE_PATH_PATTERNS) if (re.test(text)) hits.add(name);
  if (options.checkOutcomeProse !== false) {
    for (const [name, re] of OUTCOME_LEAK_PATTERNS) if (re.test(text)) hits.add(name);
  }
  for (const rawName of options.forbiddenNames ?? []) {
    const cleanName = rawName.trim();
    if (!cleanName) continue;
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("(?<![\\p{L}\\p{N}])" + escaped + "(?![\\p{L}\\p{N}])", "iu").test(text)) {
      hits.add("forbidden-name");
      break;
    }
  }
  return [...hits];
}

/** Validate a blind pre-decision record against outcome keys, post-cutoff timestamps, and privacy leaks. */
export function validatePreDecisionRecord(
  record: unknown,
  options: PreDecisionValidationOptions = {},
): PreDecisionValidationResult {
  const violations: string[] = [];
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, violations: ["invalid-record:expected-object"] };
  }
  const proto = Object.getPrototypeOf(record);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, violations: ["invalid-record:expected-plain-object"] };
  }
  const obj = record as Record<string, unknown>;
  const rawCutoff = options.cutoffTimestampUtc ?? (typeof obj.cutoff_timestamp_utc === "string" ? obj.cutoff_timestamp_utc : undefined);
  let cutoffMs: number | null = null;
  if (rawCutoff !== undefined) {
    cutoffMs = parseStrictIsoTimestampMs(rawCutoff);
    if (cutoffMs === null) violations.push("invalid-cutoff-timestamp");
  } else if (options.requireCutoffTimestamp !== false) {
    violations.push("missing-cutoff-timestamp");
  }

  const scanString = (value: string, loc: string): void => {
    for (const hit of scanForPrivacyLeaks(value, { forbiddenNames: options.forbiddenNames, checkOutcomeProse: true })) {
      violations.push(`${hit}@${loc}`);
    }
    if (cutoffMs !== null) {
      for (const match of value.matchAll(ISO_TS_SCAN_RE)) {
        const tsMs = parseStrictIsoTimestampMs(normalizeScannedIsoTimestamp(match[0]));
        if (tsMs !== null && tsMs > cutoffMs) violations.push(`post-cutoff-timestamp@${loc}`);
      }
    }
  };

  const active = new Set<object>();
  const visited = new Set<object>();
  const walk = (node: unknown, path: string): void => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") { scanString(node, path); return; }
    if (typeof node !== "object") return;
    if (node instanceof Date) {
      const ms = node.getTime();
      if (!Number.isFinite(ms)) violations.push(`invalid-date@${path}`);
      else if (cutoffMs !== null && ms > cutoffMs) violations.push(`post-cutoff-timestamp@${path}`);
      return;
    }
    if (node instanceof URL) { scanString(node.href, path); return; }
    if (node instanceof RegExp) { scanString(node.source, path); return; }
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      violations.push(`unsupported-binary-object@${path}`);
      return;
    }
    if (active.has(node)) { violations.push(`cyclic-reference@${path}`); return; }
    if (visited.has(node)) return;
    active.add(node);
    try {
      if (node instanceof Error) {
        if (typeof node.name === "string") scanString(node.name, `${path}.name`);
        if (typeof node.message === "string") scanString(node.message, `${path}.message`);
        if (typeof node.stack === "string") scanString(node.stack, `${path}.stack`);
        if ("cause" in node) walk((node as Error & { cause?: unknown }).cause, `${path}.cause`);
        if (node instanceof AggregateError) walk(node.errors, `${path}.errors`);
        for (const [k, v] of Object.entries(node as unknown as Record<string, unknown>)) {
          if (FORBIDDEN_OUTCOME_KEYS.has(k.toLowerCase())) violations.push(`forbidden-key:${path}.${k}`);
          scanString(k, `${path}.<key>`);
          walk(v, `${path}.${k}`);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], `${path}[${i}]`);
        return;
      }
      if (node instanceof Map) {
        let idx = 0;
        for (const [k, v] of node.entries()) {
          if (typeof k === "string" && FORBIDDEN_OUTCOME_KEYS.has(k.toLowerCase())) {
            violations.push(`forbidden-key:${path}<map>[${idx}]`);
          }
          walk(k, `${path}<mapKey>[${idx}]`);
          walk(v, `${path}<mapVal>[${idx}]`);
          idx++;
        }
        return;
      }
      if (node instanceof Set) {
        let idx = 0;
        for (const item of node.values()) walk(item, `${path}<set>[${idx++}]`);
        return;
      }
      const nodeProto = Object.getPrototypeOf(node);
      if (nodeProto !== Object.prototype && nodeProto !== null) {
        violations.push(`unsupported-object-type@${path}`);
        return;
      }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_OUTCOME_KEYS.has(k.toLowerCase())) violations.push(`forbidden-key:${path}.${k}`);
        scanString(k, `${path}.<key>`);
        walk(v, `${path}.${k}`);
      }
    } finally {
      active.delete(node);
      visited.add(node);
    }
  };
  walk(obj, "$");
  return { ok: violations.length === 0, violations };
}

export interface DisjointnessRegistry {
  diagnostic_ids?: readonly string[]; diagnostic_id_sha256s?: readonly string[];
  diagnostic_pr_refs?: readonly string[]; diagnostic_pr_sha256s?: readonly string[];
  diagnostic_commit_shas?: readonly string[]; diagnostic_commit_sha256s?: readonly string[];
  diagnostic_thread_refs?: readonly string[]; diagnostic_thread_sha256s?: readonly string[];
  diagnostic_content_sha256s?: readonly string[];
}
export interface HoldoutCandidateRef {
  item_id: string; pr_refs?: readonly string[]; commit_shas?: readonly string[];
  thread_refs?: readonly string[]; content_sha256?: string;
}
export interface DisjointnessOverlap {
  candidate_id: string; field: "id" | "pr_ref" | "commit_sha" | "thread_ref" | "content_sha256"; value_sha256: string;
}
export interface DisjointnessCheckResult { ok: boolean; candidates_checked: number; overlaps: DisjointnessOverlap[]; }

const norm = (s: string): string => s.trim().toLowerCase();

/** Canonicalize GitHub PR URLs and owner/repo/pull/N forms to lowercase owner/repo#N before hashing. */
export function canonicalizePrRef(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const urlMatch = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (urlMatch) return `${urlMatch[1]!.toLowerCase()}/${urlMatch[2]!.toLowerCase()}#${urlMatch[3]!}`;
  const pathMatch = /^([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (pathMatch) return `${pathMatch[1]!.toLowerCase()}/${pathMatch[2]!.toLowerCase()}#${pathMatch[3]!}`;
  const shortMatch = /^([^/\s]+)\/([^/\s#]+)#(\d+)$/i.exec(trimmed);
  if (shortMatch) return `${shortMatch[1]!.toLowerCase()}/${shortMatch[2]!.toLowerCase()}#${shortMatch[3]!}`;
  return trimmed.toLowerCase();
}

function makeHashSet(raw?: readonly string[], prehashed?: readonly string[], canonicalize: (s: string) => string = norm): Set<string> {
  const out = new Set<string>();
  for (const r of raw ?? []) { const n = canonicalize(r); if (n) out.add(sha256Text(n)); }
  for (const h of prehashed ?? []) { const n = norm(h); if (n) out.add(n); }
  return out;
}

/** Fail closed if any candidate holdout overlaps diagnostic corpora by ID, PR ref, commit SHA, thread ref, or digest. */
export function checkDiagnosticHoldoutDisjointness(
  candidates: readonly HoldoutCandidateRef[],
  registry: DisjointnessRegistry,
): DisjointnessCheckResult {
  const idHashes = makeHashSet(registry.diagnostic_ids, registry.diagnostic_id_sha256s);
  const prHashes = makeHashSet(registry.diagnostic_pr_refs, registry.diagnostic_pr_sha256s, canonicalizePrRef);
  const shaHashes = makeHashSet(registry.diagnostic_commit_shas, registry.diagnostic_commit_sha256s);
  const hasHashedCommitRegistry = (registry.diagnostic_commit_sha256s ?? []).some((h) => Boolean(norm(h)));
  const rawShas = (registry.diagnostic_commit_shas ?? []).map(norm).filter((s) => HEX_SHA_RE.test(s));
  const threadHashes = makeHashSet(registry.diagnostic_thread_refs, registry.diagnostic_thread_sha256s);
  const contentHashes = new Set((registry.diagnostic_content_sha256s ?? []).map(norm).filter(Boolean));
  const overlaps: DisjointnessOverlap[] = [];
  const seenIds = new Set<string>();

  for (const cand of candidates) {
    const normId = norm(cand.item_id), idDigest = sha256Text(normId);
    if (!normId || seenIds.has(normId) || idHashes.has(idDigest)) {
      overlaps.push({ candidate_id: cand.item_id, field: "id", value_sha256: idDigest });
    }
    if (normId) seenIds.add(normId);
    for (const pr of cand.pr_refs ?? []) {
      const digest = sha256Text(canonicalizePrRef(pr));
      if (prHashes.has(digest)) overlaps.push({ candidate_id: cand.item_id, field: "pr_ref", value_sha256: digest });
    }
    for (const sha of cand.commit_shas ?? []) {
      const n = norm(sha), digest = sha256Text(n);
      const prefixHit = HEX_SHA_RE.test(n) && rawShas.some((d) => d.startsWith(n) || n.startsWith(d));
      const unresolvedAbbrev = hasHashedCommitRegistry && !FULL_HEX_SHA_RE.test(n);
      if (shaHashes.has(digest) || prefixHit || unresolvedAbbrev) {
        overlaps.push({ candidate_id: cand.item_id, field: "commit_sha", value_sha256: digest });
      }
    }
    for (const th of cand.thread_refs ?? []) {
      const digest = sha256Text(norm(th));
      if (threadHashes.has(digest)) overlaps.push({ candidate_id: cand.item_id, field: "thread_ref", value_sha256: digest });
    }
    if (cand.content_sha256) {
      const c = norm(cand.content_sha256);
      if (contentHashes.has(c)) overlaps.push({ candidate_id: cand.item_id, field: "content_sha256", value_sha256: c });
    }
  }
  return { ok: overlaps.length === 0, candidates_checked: candidates.length, overlaps };
}
