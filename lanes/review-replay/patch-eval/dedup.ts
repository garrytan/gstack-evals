// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic exclusion-manifest and review-replay catalog deduplicator.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCatalog } from "../catalog/catalog.ts";
import { sha256 } from "../../review-noloss/suite.ts";
import { PatchEvalError } from "./types.ts";

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface DedupIndex {
  exclude_source_sha256: string | null;
  exclude_count: number;
  catalog_count: number;
  exclude_pr_refs: Set<string>;
  exclude_pr_urls: Set<string>;
  exclude_shas: Set<string>;
  catalog_pr_refs: Set<string>;
  catalog_shas: Set<string>;
}

export interface CandidateRef {
  id: string;
  repo: string;
  pr_number: number;
  pr_url?: string;
  shas?: string[];
}

export interface DedupVerdict {
  id: string;
  pr_ref: string;
  status: "allow" | "exclude_manifest" | "exclude_catalog";
  reasons: string[];
}

export interface DedupManifest {
  schema_version: "patch-eval-dedup-manifest-v1";
  generated_at_utc: string;
  exclude_source_sha256: string | null;
  exclude_entries: number;
  catalog_entries: number;
  candidates_checked: number;
  allowed_count: number;
  excluded_manifest_count: number;
  excluded_catalog_count: number;
  verdicts: DedupVerdict[];
}

export function normalizePrRef(repo: string, prNumber: number): string {
  return repo.trim().toLowerCase() + "#" + String(prNumber);
}

export function normalizePrUrl(repo: string, prNumber: number, explicitUrl?: string): string {
  if (explicitUrl && explicitUrl.trim()) {
    return explicitUrl.trim().replace(/\/+$/, "").toLowerCase();
  }
  return "https://github.com/" + repo.trim().toLowerCase() + "/pull/" + String(prNumber);
}

function addValidSha(set: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const clean = raw.trim().toLowerCase();
  if (HEX_SHA_RE.test(clean)) set.add(clean);
}

function shaMatchesIndex(candidateSha: string, indexedShas: ReadonlySet<string>): boolean {
  if (indexedShas.has(candidateSha)) return true;
  for (const indexed of indexedShas) {
    if (indexed.startsWith(candidateSha) || candidateSha.startsWith(indexed)) {
      return true;
    }
  }
  return false;
}

export function buildDedupIndex(options: {
  excludeManifestJsonlPath?: string | null;
  catalogDirs?: string[];
}): DedupIndex {
  const excludePrRefs = new Set<string>();
  const excludePrUrls = new Set<string>();
  const excludeShas = new Set<string>();
  const catalogPrRefs = new Set<string>();
  const catalogShas = new Set<string>();

  let excludeSha: string | null = null;
  let excludeCount = 0;

  if (options.excludeManifestJsonlPath) {
    if (!existsSync(options.excludeManifestJsonlPath)) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_DEDUP",
        "exclusion manifest not found: " + options.excludeManifestJsonlPath,
      );
    }
    const raw = readFileSync(options.excludeManifestJsonlPath, "utf8");
    excludeSha = sha256(raw);
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const row = JSON.parse(trimmed) as {
        repo?: string;
        pr_number?: number;
        pr_ref?: string;
        pr_url?: string;
        base_sha?: string;
        initial_pre_review_head_sha?: string;
        head_sha?: string;
        merge_sha?: string;
      };
      excludeCount++;
      if (row.repo && typeof row.pr_number === "number") {
        excludePrRefs.add(normalizePrRef(row.repo, row.pr_number));
        excludePrUrls.add(normalizePrUrl(row.repo, row.pr_number, row.pr_url));
      }
      if (row.pr_ref) excludePrRefs.add(row.pr_ref.trim().toLowerCase());
      if (row.pr_url) excludePrUrls.add(row.pr_url.trim().replace(/\/+$/, "").toLowerCase());
      for (const s of [row.base_sha, row.initial_pre_review_head_sha, row.head_sha, row.merge_sha]) {
        addValidSha(excludeShas, s);
      }
    }
  }

  let catalogCount = 0;
  for (const dir of options.catalogDirs ?? []) {
    if (!existsSync(dir)) continue;
    const loaded = loadCatalog(dir);
    if (loaded.problems.length > 0) {
      const summary = loaded.problems.slice(0, 5).map((p) => p.file + ":" + p.message).join("; ");
      throw new PatchEvalError(
        "E_PATCH_EVAL_DEDUP",
        "catalog dir " + dir + " has " + loaded.problems.length + " invalid file(s): " + summary,
      );
    }
    for (const c of loaded.cases) {
      catalogCount++;
      if (c.repo && typeof c.pr === "number") {
        catalogPrRefs.add(normalizePrRef(c.repo, c.pr));
      }
      if (c.repo && typeof c.fix?.pr === "number") {
        catalogPrRefs.add(normalizePrRef(c.repo, c.fix.pr));
      }
      for (const s of [c.merge_base, c.reviewed_head, c.fix?.commit, c.diff_range?.from, c.diff_range?.to]) {
        addValidSha(catalogShas, s);
      }
      for (const decoy of c.decoys ?? []) {
        if (decoy.repo && typeof decoy.pr === "number") {
          catalogPrRefs.add(normalizePrRef(decoy.repo, decoy.pr));
        }
        addValidSha(catalogShas, decoy.range?.from);
        addValidSha(catalogShas, decoy.range?.to);
      }
    }
    for (const p of loaded.plans) {
      catalogCount++;
      if (p.repo && typeof p.pr === "number") {
        catalogPrRefs.add(normalizePrRef(p.repo, p.pr));
      }
      addValidSha(catalogShas, p.merge_base);
      addValidSha(catalogShas, p.reviewed_head);
    }
  }

  return {
    exclude_source_sha256: excludeSha,
    exclude_count: excludeCount,
    catalog_count: catalogCount,
    exclude_pr_refs: excludePrRefs,
    exclude_pr_urls: excludePrUrls,
    exclude_shas: excludeShas,
    catalog_pr_refs: catalogPrRefs,
    catalog_shas: catalogShas,
  };
}

export function checkCandidateDedup(candidate: CandidateRef, index: DedupIndex): DedupVerdict {
  const prRef = normalizePrRef(candidate.repo, candidate.pr_number);
  const prUrl = normalizePrUrl(candidate.repo, candidate.pr_number, candidate.pr_url);
  const shas = (candidate.shas ?? [])
    .map((s) => s.trim().toLowerCase())
    .filter((s) => HEX_SHA_RE.test(s));

  const manifestReasons: string[] = [];
  if (index.exclude_pr_refs.has(prRef)) manifestReasons.push("exclude_manifest_pr_ref:" + prRef);
  if (index.exclude_pr_urls.has(prUrl)) manifestReasons.push("exclude_manifest_pr_url:" + prUrl);
  for (const s of shas) {
    if (shaMatchesIndex(s, index.exclude_shas)) manifestReasons.push("exclude_manifest_sha:" + s.slice(0, 12));
  }
  if (manifestReasons.length > 0) {
    return { id: candidate.id, pr_ref: prRef, status: "exclude_manifest", reasons: manifestReasons };
  }

  const catReasons: string[] = [];
  if (index.catalog_pr_refs.has(prRef)) catReasons.push("catalog_pr_ref:" + prRef);
  for (const s of shas) {
    if (shaMatchesIndex(s, index.catalog_shas)) catReasons.push("catalog_sha:" + s.slice(0, 12));
  }
  if (catReasons.length > 0) {
    return { id: candidate.id, pr_ref: prRef, status: "exclude_catalog", reasons: catReasons };
  }

  return { id: candidate.id, pr_ref: prRef, status: "allow", reasons: [] };
}

export function buildDedupManifest(candidates: readonly CandidateRef[], index: DedupIndex): DedupManifest {
  const seenPrRefs = new Set<string>();
  const seenPrUrls = new Set<string>();
  const seenShas = new Set<string>();

  const verdicts: DedupVerdict[] = [];
  for (const c of candidates) {
    const base = checkCandidateDedup(c, index);
    if (base.status !== "allow") {
      verdicts.push(base);
      continue;
    }
    const prRef = normalizePrRef(c.repo, c.pr_number);
    const prUrl = normalizePrUrl(c.repo, c.pr_number, c.pr_url);
    const shas = (c.shas ?? []).map((s) => s.trim().toLowerCase()).filter((s) => HEX_SHA_RE.test(s));
    const dupReasons: string[] = [];
    if (seenPrRefs.has(prRef)) dupReasons.push("batch_duplicate_pr_ref:" + prRef);
    if (seenPrUrls.has(prUrl)) dupReasons.push("batch_duplicate_pr_url:" + prUrl);
    for (const s of shas) {
      if (shaMatchesIndex(s, seenShas)) dupReasons.push("batch_duplicate_sha:" + s.slice(0, 12));
    }
    if (dupReasons.length > 0) {
      verdicts.push({ id: c.id, pr_ref: prRef, status: "exclude_manifest", reasons: dupReasons });
      continue;
    }
    seenPrRefs.add(prRef);
    seenPrUrls.add(prUrl);
    for (const s of shas) seenShas.add(s);
    verdicts.push(base);
  }

  return {
    schema_version: "patch-eval-dedup-manifest-v1",
    generated_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    exclude_source_sha256: index.exclude_source_sha256,
    exclude_entries: index.exclude_count,
    catalog_entries: index.catalog_count,
    candidates_checked: verdicts.length,
    allowed_count: verdicts.filter((v) => v.status === "allow").length,
    excluded_manifest_count: verdicts.filter((v) => v.status === "exclude_manifest").length,
    excluded_catalog_count: verdicts.filter((v) => v.status === "exclude_catalog").length,
    verdicts,
  };
}

export function assertCohortDedupClean(candidates: readonly CandidateRef[], index: DedupIndex): DedupManifest {
  const manifest = buildDedupManifest(candidates, index);
  const collisions = manifest.verdicts.filter((v) => v.status !== "allow");
  if (collisions.length > 0) {
    const summary = collisions.map((c) => c.id + "(" + c.reasons.join(",") + ")").join("; ");
    throw new PatchEvalError("E_PATCH_EVAL_DEDUP", "cohort collides with exclusion manifest or existing catalog: " + summary);
  }
  return manifest;
}

export function defaultCatalogDirs(repoRoot: string): string[] {
  return [
    join(repoRoot, "lanes", "review-replay", "catalog", "noloss"),
    join(repoRoot, "lanes", "review-replay", "catalog", "public"),
  ];
}
