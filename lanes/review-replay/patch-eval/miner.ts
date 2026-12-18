// Copyright (c) 2026 Garry Tan. MIT License.
// 5-stratum candidate miner for public repositories.
// Lifts hard exclusions on Markdown skills, CI workflows, failed/abandoned PRs,
// deletion wins, and justified no-ops while adding exclusion-manifest deduplication,
// initial_ask/timed_steers split, and context_provenance.
import { checkCandidateDedup, HEX_SHA_RE, normalizePrRef, normalizePrUrl, shaMatchesIndex, type DedupIndex } from "./dedup.ts";
import {
  PatchEvalError,
  type ContextProvenance,
  type PrKind,
  type RiskTier,
  type TaskStratum,
  type TierPrior,
  type TimedSteer,
} from "./types.ts";

export interface RawPrRecord {
  repo: string;
  is_private: boolean;
  number: number;
  url: string;
  title: string;
  body: string;
  state: "merged" | "closed_unmerged";
  author: string;
  head_ref_name: string;
  base_sha: string;
  head_sha: string;
  merge_sha?: string | null;
  created_at_utc: string;
  closed_or_merged_at_utc: string;
  additions: number;
  deletions: number;
  changed_files: string[];
  labels?: string[];
  has_followup_bugfix?: boolean;
  pretask_comments?: Array<{
    created_at_utc: string;
    body: string;
    source_kind: TimedSteer["source_kind"];
  }>;
}

export interface MinedCandidate {
  id: string;
  repo: string;
  pr_number: number;
  pr_ref: string;
  pr_url: string;
  title: string;
  pr_state: "merged" | "closed_unmerged";
  stratum: TaskStratum;
  is_clean_control: boolean;
  kind: PrKind;
  tier_prior: TierPrior;
  risk_tier: RiskTier;
  risk_reasons: string[];
  rank_score: number;
  agent_authored: boolean;
  tests_changed: boolean;
  pretask_base_sha: string;
  starting_patch_head_sha: string;
  pretask_cutoff_utc: string;
  initial_ask: string;
  timed_steers: TimedSteer[];
  context_provenance: ContextProvenance;
  context_provenance_note: string;
  size: { files: number; additions: number; deletions: number };
  changed_files: string[];
  flags: string[];
  excluded: string | null;
}

export interface MiningSummary {
  schema_version: "patch-eval-miner-pool-v1";
  generated_at_utc: string;
  total_scanned: number;
  admitted_count: number;
  excluded_count: number;
  counts_by_stratum: Record<TaskStratum, number>;
  counts_by_provenance: Record<ContextProvenance, number>;
  candidates: MinedCandidate[];
  excluded: Array<{ pr_ref: string; title: string; reason: string }>;
}

const HIGH_RISK_PATH_RE =
  /(?:^|\/)(?:\.github\/workflows\/|\.gstack\/|scripts\/(?:docs-only|wiki|ci-tree|gate)\.ts$|src\/(?:runner|trial|rig|errors)\/|src\/scoring\/(?:compiler-matrix|dtu|shipping-effectiveness|simplify-eval)\/|security|auth|sandbox|budget|ledger|leak|pregate)/i;
const SKILL_MD_RE = /(?:^|\/)(?:SKILL\.md(?:\.tmpl)?|AGENTS\.md|CLAUDE\.md|skills\/.*\.md)$/i;
const CI_WORKFLOW_RE = /(?:^|\/)(?:\.github\/workflows\/|\.gstack\/pregate\.json$|scripts\/(?:ci-tree|docs-only|gate|wiki)\.ts$)/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const GENERATED_ONLY_RE = /(?:lock\.json$|bun\.lock$|\.generated\.ts$|\.gen\.go$|\.snap$)/i;
const SECRETS_OR_IAC_RE = /(?:\.tf$|\.tfvars$|\.pem$|\.key$|\.env(?:\.|$)|secrets?\.ya?ml$)/i;
export const REVERT_TITLE_RE = /^(?:revert\b|\[revert\]|rollback\b)/i;

export function isRevertPrTitle(title: string): boolean {
  return REVERT_TITLE_RE.test(title.trim());
}

export function classifyRiskFromDiff(
  changedFiles: readonly string[],
  stats: { files: number; additions: number; deletions: number },
  stratum: TaskStratum,
): { risk_tier: RiskTier; risk_reasons: string[] } {
  const reasons: string[] = [];
  const runtimeFiles = changedFiles.filter(
    (f) => !TEST_FILE_RE.test(f) && !/\.(?:md|mdx|txt|json)$/i.test(f),
  );

  if (changedFiles.some((f) => HIGH_RISK_PATH_RE.test(f))) {
    reasons.push("touches_high_risk_runtime_or_gate_path");
  }
  if (stratum === "ci_workflow") reasons.push("ci_workflow_surface");
  if (stratum === "code_defect") reasons.push("historical_defect_surface");
  if (stratum === "markdown_skill" && changedFiles.some((f) => SKILL_MD_RE.test(f))) {
    reasons.push("agent_instruction_skill_surface");
  }
  if (stratum === "failed_abandoned_pr") reasons.push("failed_or_abandoned_pr_history");
  if (runtimeFiles.length > 3) reasons.push("multi_module_runtime_diff:" + runtimeFiles.length + "_files");
  if (stats.additions + stats.deletions > 400 && runtimeFiles.length >= 2) {
    reasons.push("large_multifile_diff:" + (stats.additions + stats.deletions) + "_lines");
  }

  return {
    risk_tier: reasons.length > 0 ? "high" : "low",
    risk_reasons: reasons.length > 0 ? reasons : ["bounded_localized_surface"],
  };
}

export function classifyStratum(raw: RawPrRecord): { stratum: TaskStratum; is_clean_control: boolean; kind: PrKind } {
  const files = raw.changed_files;
  const nonTest = files.filter((f) => !TEST_FILE_RE.test(f));
  const titleLower = raw.title.toLowerCase();

  if (raw.state === "closed_unmerged") {
    return { stratum: "failed_abandoned_pr", is_clean_control: false, kind: "bugfix" };
  }
  if (files.some((f) => SKILL_MD_RE.test(f))) {
    return { stratum: "markdown_skill", is_clean_control: !raw.has_followup_bugfix, kind: "docs_skill" };
  }
  if (files.some((f) => CI_WORKFLOW_RE.test(f))) {
    return { stratum: "ci_workflow", is_clean_control: !raw.has_followup_bugfix, kind: "ci" };
  }
  // Genuine deletion_win strictly excludes reverts (strict invariant)
  if (
    !isRevertPrTitle(raw.title) &&
    raw.deletions > raw.additions &&
    raw.deletions >= 20 &&
    !raw.has_followup_bugfix
  ) {
    return { stratum: "deletion_win", is_clean_control: true, kind: "cleanup" };
  }
  if (raw.has_followup_bugfix) {
    return { stratum: "code_defect", is_clean_control: false, kind: "bugfix" };
  }
  const kind: PrKind =
    /\bfix\b|bug|harden|guard/i.test(titleLower)
      ? "bugfix"
      : /\brefactor|clean|simplif|remove|delete/i.test(titleLower)
        ? "refactor"
        : nonTest.length === 0
          ? "noop"
          : "feature";
  return { stratum: "justified_noop", is_clean_control: true, kind };
}

function extractContextAndSteers(raw: RawPrRecord): {
  initial_ask: string;
  timed_steers: TimedSteer[];
  context_provenance: ContextProvenance;
  context_provenance_note: string;
} {
  const cutoffMs = Date.parse(raw.created_at_utc);
  if (!Number.isFinite(cutoffMs)) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_LEAKAGE",
      "invalid raw.created_at_utc timestamp for " + raw.repo + "#" + raw.number,
    );
  }
  const bodyClean = (raw.body ?? "").trim();
  const paragraphs = bodyClean
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith("<!--") && !/Review-Finding:/i.test(p));

  const hasObservedBody = paragraphs.length > 0 && paragraphs[0]!.length >= 25;
  const initial_ask = hasObservedBody
    ? raw.title.trim() + "\n\n" + paragraphs[0]!.slice(0, 600)
    : "Review and verify the proposed patch for: " + raw.title.trim();

  const validComments = (raw.pretask_comments ?? [])
    .map((c) => ({ c, cMs: Date.parse(c.created_at_utc) }))
    .filter((entry) => Number.isFinite(entry.cMs) && entry.cMs <= cutoffMs)
    .sort((a, b) => a.cMs - b.cMs);
  const firstCommentMs = validComments.length > 0 ? validComments[0]!.cMs : cutoffMs;
  const timed_steers: TimedSteer[] = validComments.map(({ c, cMs }) => ({
    t_offset_sec: Math.max(0, Math.round((cMs - firstCommentMs) / 1000)),
    steer_text: c.body.trim().slice(0, 500),
    source_kind: c.source_kind,
    observed_at_utc: c.created_at_utc,
  }));

  const context_provenance: ContextProvenance = hasObservedBody ? "observed_pretask" : "reconstructed";
  const context_provenance_note = hasObservedBody
    ? "Observed directly from pre-task PR title and opening problem paragraph before post-task review."
    : "Reconstructed from PR title and pre-task diff boundary because PR body lacked a pre-task problem statement.";

  return { initial_ask, timed_steers, context_provenance, context_provenance_note };
}

export function mineCandidates(
  records: readonly RawPrRecord[],
  dedupIndex: DedupIndex,
  options: { agentAuthors?: readonly string[]; maxLines?: number } = {},
): MiningSummary {
  const maxLines = options.maxLines ?? 2500;
  const agentAuthors = new Set((options.agentAuthors ?? ["capy-ai[bot]", "app/capy-ai", "claude", "codex"]).map((a) => a.toLowerCase()));

  const candidates: MinedCandidate[] = [];
  const excluded: Array<{ pr_ref: string; title: string; reason: string }> = [];
  const seenPrRefs = new Set<string>();
  const seenPrUrls = new Set<string>();
  const seenShas = new Set<string>();

  for (const raw of records) {
    const prRef = raw.repo.trim() + "#" + raw.number;
    if (raw.is_private !== false) {
      throw new PatchEvalError("E_PATCH_EVAL_SEALED", "private or unverified repository export forbidden: " + raw.repo);
    }

    const normRef = normalizePrRef(raw.repo, raw.number);
    const normUrl = normalizePrUrl(raw.repo, raw.number, raw.url);
    const candShas = [raw.head_sha, ...(raw.merge_sha ? [raw.merge_sha] : [])]
      .map((s) => (s ?? "").trim().toLowerCase())
      .filter((s) => HEX_SHA_RE.test(s));
    if (
      seenPrRefs.has(normRef) ||
      seenPrUrls.has(normUrl) ||
      candShas.some((s) => shaMatchesIndex(s, seenShas))
    ) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "batch_duplicate" });
      continue;
    }

    const dedup = checkCandidateDedup(
      {
        id: prRef,
        repo: raw.repo,
        pr_number: raw.number,
        pr_url: raw.url,
        shas: [raw.head_sha, ...(raw.merge_sha ? [raw.merge_sha] : [])],
      },
      dedupIndex,
    );
    if (dedup.status !== "allow") {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: dedup.reasons.join(",") });
      continue;
    }

    if (raw.changed_files.length === 0) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "empty_diff" });
      continue;
    }
    if (raw.changed_files.some((f) => SECRETS_OR_IAC_RE.test(f))) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "secrets_or_iac_path" });
      continue;
    }
    if (raw.changed_files.every((f) => GENERATED_ONLY_RE.test(f))) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "generated_only_diff" });
      continue;
    }
    if (raw.additions + raw.deletions > maxLines) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "exceeds_max_lines:" + maxLines });
      continue;
    }
    if (isRevertPrTitle(raw.title) || /^(?:cherry-pick|release|bump version)/i.test(raw.title.trim())) {
      excluded.push({ pr_ref: prRef, title: raw.title, reason: "release_or_revert_pr" });
      continue;
    }

    seenPrRefs.add(normRef);
    seenPrUrls.add(normUrl);
    for (const s of candShas) seenShas.add(s);

    const { stratum, is_clean_control, kind } = classifyStratum(raw);
    const totalLines = raw.additions + raw.deletions;
    const testsChanged = raw.changed_files.some((f) => TEST_FILE_RE.test(f));
    const agentAuthored =
      agentAuthors.has(raw.author.toLowerCase()) ||
      /^(?:capy|agent|factory|codex|claude)\//i.test(raw.head_ref_name);

    const tier_prior: TierPrior =
      raw.changed_files.length <= 3 && totalLines <= 100
        ? "easy"
        : totalLines > 400 || raw.changed_files.length >= 6 || stratum === "failed_abandoned_pr"
          ? "hard"
          : "medium";

    const { risk_tier, risk_reasons } = classifyRiskFromDiff(
      raw.changed_files,
      { files: raw.changed_files.length, additions: raw.additions, deletions: raw.deletions },
      stratum,
    );

    const ctx = extractContextAndSteers(raw);
    const flags: string[] = [];
    if (!testsChanged) flags.push("no-tests");
    if (ctx.context_provenance === "reconstructed") flags.push("reconstructed-context");
    if (risk_tier === "high") flags.push("high-risk");

    let rank = 0;
    if (tier_prior !== "hard" && agentAuthored) rank += 3;
    if (tier_prior === "hard" && !agentAuthored) rank += 3;
    if (testsChanged) rank += 2;
    if (ctx.context_provenance === "observed_pretask") rank += 2;
    if (stratum !== "justified_noop") rank += 1;
    if (flags.includes("reconstructed-context")) rank -= 1;

    const slug = raw.repo.split("/").pop() ?? raw.repo;
    candidates.push({
      id: slug + "-" + raw.number + "-" + stratum,
      repo: raw.repo,
      pr_number: raw.number,
      pr_ref: prRef,
      pr_url: raw.url,
      title: raw.title,
      pr_state: raw.state,
      stratum,
      is_clean_control,
      kind,
      tier_prior,
      risk_tier,
      risk_reasons,
      rank_score: rank,
      agent_authored: agentAuthored,
      tests_changed: testsChanged,
      pretask_base_sha: raw.base_sha,
      starting_patch_head_sha: raw.head_sha,
      pretask_cutoff_utc: raw.created_at_utc,
      initial_ask: ctx.initial_ask,
      timed_steers: ctx.timed_steers,
      context_provenance: ctx.context_provenance,
      context_provenance_note: ctx.context_provenance_note,
      size: { files: raw.changed_files.length, additions: raw.additions, deletions: raw.deletions },
      changed_files: [...raw.changed_files],
      flags,
      excluded: null,
    });
  }

  candidates.sort((a, b) => b.rank_score - a.rank_score || b.pretask_cutoff_utc.localeCompare(a.pretask_cutoff_utc));

  const countsByStratum: Record<TaskStratum, number> = {
    failed_abandoned_pr: 0,
    markdown_skill: 0,
    ci_workflow: 0,
    deletion_win: 0,
    justified_noop: 0,
    code_defect: 0,
  };
  const countsByProvenance: Record<ContextProvenance, number> = {
    observed_pretask: 0,
    reconstructed: 0,
  };
  for (const c of candidates) {
    countsByStratum[c.stratum]++;
    countsByProvenance[c.context_provenance]++;
  }

  return {
    schema_version: "patch-eval-miner-pool-v1",
    generated_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    total_scanned: records.length,
    admitted_count: candidates.length,
    excluded_count: excluded.length,
    counts_by_stratum: countsByStratum,
    counts_by_provenance: countsByProvenance,
    candidates,
    excluded,
  };
}
