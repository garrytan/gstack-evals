// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic exclusion-manifest and review-replay catalog deduplicator.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCatalog } from "../catalog/catalog.ts";
import { sha256 } from "../../review-noloss/suite.ts";
import { PatchEvalError } from "./types.ts";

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
        if (typeof s === "string" && s.trim().length >= 7) {
          excludeShas.add(s.trim().toLowerCase());
        }
      }
    }
  }

  let catalogCount = 0;
  for (const dir of options.catalogDirs ?? []) {
    if (!existsSync(dir)) continue;
    const loaded = loadCatalog(dir);
    for (const c of loaded.cases) {
      catalogCount++;
      if (c.repo && typeof c.pr === "number") {
        catalogPrRefs.add(normalizePrRef(c.repo, c.pr));
      }
      if (c.repo && typeof c.fix?.pr === "number") {
        catalogPrRefs.add(normalizePrRef(c.repo, c.fix.pr));
      }
      for (const s of [c.merge_base, c.reviewed_head, c.fix?.commit]) {
        if (typeof s === "string" && s.trim().length >= 7) {
          catalogShas.add(s.trim().toLowerCase());
        }
      }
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
  const shas = (candidate.shas ?? []).map((s) => s.trim().toLowerCase()).filter((s) => s.length >= 7);

  const manifestReasons: string[] = [];
  if (index.exclude_pr_refs.has(prRef)) manifestReasons.push("exclude_manifest_pr_ref:" + prRef);
  if (index.exclude_pr_urls.has(prUrl)) manifestReasons.push("exclude_manifest_pr_url:" + prUrl);
  for (const s of shas) {
    if (index.exclude_shas.has(s)) manifestReasons.push("exclude_manifest_sha:" + s.slice(0, 12));
  }
  if (manifestReasons.length > 0) {
    return { id: candidate.id, pr_ref: prRef, status: "exclude_manifest", reasons: manifestReasons };
  }

  const catReasons: string[] = [];
  if (index.catalog_pr_refs.has(prRef)) catReasons.push("catalog_pr_ref:" + prRef);
  for (const s of shas) {
    if (index.catalog_shas.has(s)) catReasons.push("catalog_sha:" + s.slice(0, 12));
  }
  if (catReasons.length > 0) {
    return { id: candidate.id, pr_ref: prRef, status: "exclude_catalog", reasons: catReasons };
  }

  return { id: candidate.id, pr_ref: prRef, status: "allow", reasons: [] };
}

export function buildDedupManifest(candidates: readonly CandidateRef[], index: DedupIndex): DedupManifest {
  const verdicts = candidates.map((c) => checkCandidateDedup(c, index));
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
