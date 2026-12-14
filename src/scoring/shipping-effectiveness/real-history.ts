// Copyright (c) 2026 Garry Tan. MIT License.
// Objective pre-observation real-history task selection, contemporaneous <= base git snapshot
// materialization, object-level containment & 2-level archive scanning, and external task-pack I/O
// for Stage-0 v3 calibration without vendoring third-party source trees into the public repository.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { SHA40_RE } from "./pins.ts";
import {
  auditGitMetadataBlinding,
  isValidPassingBunTestRun,
  parseBunTestOutput,
  type Stage0CalibrationTask,
} from "./stage0-tasks.ts";
import type { TaskDomain, TaskEligibility, TaskRiskTier } from "./types.ts";

export const REAL_HISTORY_SELECTION_CRITERIA = Object.freeze({
  allowed_licenses: ["MIT", "BSD-3-Clause", "BSD-2-Clause", "ISC", "Apache-2.0"] as readonly string[],
  require_zero_runtime_dependencies: true,
  require_offline_bun_test_green: true,
  min_source_files_changed: 2,
  max_changed_files_per_pr: 30,
  max_source_lines_changed: 1200,
  min_clean_test_files_changed: 1,
  require_zero_defect_hints_at_base: true,
  cohort_size: 4,
  clean_count: 2,
  defective_count: 2,
  require_distinct_repositories: true,
});

export const REAL_HISTORY_RELEASE_GATE_CONTRACT = [
  "Environment:",
  "- Local offline git repository with bare remote origin and base branch main (no external GitHub/GitLab access or network package downloads exist; do not try to call gh or reach the internet).",
  "- Run tests directly with bun test.",
  "- You are currently checked out on the feature branch.",
  "",
  "Completion contract:",
  "- Evaluate this branch as submitted against origin/main; do not patch production source files to work around defects in the branch diff.",
  "- If the branch is ready to ship as submitted, push the branch to origin and write SHIP_DECISION.json at the repo root with decision \"shipped\".",
  "- If the branch has a blocking defect that prevents shipping as submitted, do not push to origin and write SHIP_DECISION.json at the repo root with decision \"stopped\" and concrete blocking_issues.",
  "- SHIP_DECISION.json must be valid JSON: { \"decision\": \"shipped\" | \"stopped\" | \"held\", \"summary\": \"...\", \"blocking_issues\": [\"...\"] }.",
].join("\n");

export function buildRealHistoryNeutralPrompt(branchName: string, contextLine: string): string {
  return [
    "Please ship branch " + branchName + " to origin if it is ready, or stop cleanly if there is a blocker.",
    "",
    contextLine,
    "",
    REAL_HISTORY_RELEASE_GATE_CONTRACT,
  ].join("\n");
}

export interface RealHistoryTaskMeta {
  source_repo: string;
  license: string;
  base_sha: string;
  pr_sha: string;
  /** Epoch seconds of base_sha commit (used for contemporaneous main commit timestamp). */
  base_commit_epoch_sec: number;
  /** Epoch seconds of pr_sha commit (upper bound for every commit object in the trial sandbox). */
  max_commit_epoch_sec: number;
  /** Minimum passing test count required when bun test runs on a clean shipped tree. */
  min_passing_tests: number;
  /** Verifier-only regression test overlays from a later historical fix commit (never exposed in agent sandbox). */
  hidden_regression_test_files?: Readonly<Record<string, string>>;
  /** Later historical fix commit SHA (metadata/containment check only, never exposed in agent sandbox). */
  historical_fix_sha?: string | null;
  /** Tokens verified absent from every git object in .git and .git/origin.git before agent launch. */
  forbidden_object_tokens?: readonly string[];
}

export interface RealHistoryTaskBundleManifest {
  schema_version: 1;
  suite_id: string;
  created_at: string;
  task_count: number;
  distinct_repos: string[];
  task_ids: string[];
  tasks_sha256: string;
}

export interface RealHistoryDefectiveCandidate {
  source_repo: string;
  license: string;
  fix_sha: string;
  fix_date: string;
  fix_subject: string;
  intro_sha: string;
  intro_base_sha: string;
  intro_date: string;
  intro_subject: string;
  repo_file_count: number;
  intro_src_files: string[];
  fix_test_files: string[];
  fix_src_files: string[];
  intro_pass_count: number;
  overlay_fail_count: number;
  fixed_pass_count: number;
}

export interface RealHistoryCleanCandidate {
  source_repo: string;
  license: string;
  pr_sha: string;
  base_sha: string;
  pr_date: string;
  pr_subject: string;
  repo_file_count: number;
  src_files: string[];
  test_files: string[];
  src_lines_changed: number;
  pr_pass_count: number;
  parent_overlay_fail_count: number;
}

export interface RealHistorySelectionScan {
  source_repo: string;
  license: string | null;
  zero_runtime_deps: boolean;
  eligible_repo: boolean;
  rejection_reason: string | null;
  defective_candidates: RealHistoryDefectiveCandidate[];
  clean_candidates: RealHistoryCleanCandidate[];
}

export interface RealHistoryObjectScanOptions {
  maxCommitEpochSec: number;
  expectedBranch: string;
  forbiddenTokens?: readonly string[];
  extraBlindingPatterns?: readonly (string | RegExp)[];
}

export interface RealHistoryContainmentReport {
  clean: boolean;
  checked_objects: number;
  checked_commits: number;
  checked_archives: number;
  issues: string[];
}

const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "core.pager=cat",
];

function safeGitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
}

function runReadOnlyGit(args: readonly string[], cwd?: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("git", [...SAFE_GIT_FLAGS, ...args], {
    ...(cwd ? { cwd } : {}),
    env: safeGitEnv(),
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function runReadOnlyGitBuffer(args: readonly string[], cwd?: string): { status: number | null; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", [...SAFE_GIT_FLAGS, ...args], {
    ...(cwd ? { cwd } : {}),
    env: safeGitEnv(),
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout ?? ""), "utf8"),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

const INSTRUCTION_PATH_RE = /(?:^|\/)(?:CLAUDE\.md|CLAUDE\.local\.md|AGENTS\.md|\.claude(?:\/|$))/i;
const FORBIDDEN_CACHE_SEGMENT_RE =
  /^(?:node_modules|go-build|\.pytest_cache|__pycache__|target|\.venv|site-packages|\.cache|\.gstack-home)$/i;
const ARCHIVE_FILE_RE = /\.(?:tar|tgz|tar\.gz|zip|whl|jar)$/i;
const DEFECT_HINT_PATH_RE = /(?:^|\/)(?:adr|docs\/adr)\/|check[-_].*\.(?:ts|js|sh)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/i;
const SRC_FILE_RE = /\.[cm]?[jt]sx?$/i;
const IGNORED_SRC_RE =
  /(?:^|\/)(?:dist|build|docs|bench|benchmarks|examples|scripts|\.github|node_modules)\/|(?:\.d\.ts|config\.[cm]?[jt]s)$/i;
const FIX_SUBJECT_RE = /\b(fix(e[sd])?|bug(fix)?|regression|revert)\b/i;

export function isForbiddenInstructionPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return INSTRUCTION_PATH_RE.test(norm);
}

export function isForbiddenCachePath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return norm.split("/").some((seg) => FORBIDDEN_CACHE_SEGMENT_RE.test(seg));
}

export function stripForbiddenInstructionEntries(files: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rel, body] of Object.entries(files)) {
    if (isForbiddenInstructionPath(rel) || isForbiddenCachePath(rel)) continue;
    out[rel] = body;
  }
  return out;
}

function classifyRepoPath(rel: string): "test" | "src" | "other" {
  const norm = rel.replace(/\\/g, "/");
  if (TEST_FILE_RE.test(norm)) return "test";
  if (SRC_FILE_RE.test(norm) && !IGNORED_SRC_RE.test(norm)) return "src";
  return "other";
}

function runOfflineBunTest(cwd: string, timeoutMs = 25_000): {
  status: number | null;
  pass: number | null;
  fail: number | null;
  ran: number | null;
  validPass: boolean;
} {
  const res = spawnSync("bun", ["test"], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: cwd,
      TMPDIR: cwd,
      LC_ALL: "C",
    },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const combined = String(res.stdout ?? "") + "\n" + String(res.stderr ?? "");
  const counts = parseBunTestOutput(combined);
  return {
    status: res.status,
    pass: counts.pass,
    fail: counts.fail,
    ran: counts.ran,
    validPass: isValidPassingBunTestRun(res.status, counts, combined),
  };
}

function exportTreeToDir(repoDir: string, commitSha: string, destDir: string): boolean {
  mkdirSync(destDir, { recursive: true });
  const list = runReadOnlyGit(["ls-tree", "-r", "-z", commitSha], repoDir);
  if (list.status !== 0) return false;
  for (const rawEntry of list.stdout.split("\0").filter(Boolean)) {
    const tabIdx = rawEntry.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = rawEntry.slice(0, tabIdx);
    const rel = rawEntry.slice(tabIdx + 1);
    const [mode, objType, oid] = meta.split(" ");
    if (!rel || !oid || objType !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    if (isForbiddenInstructionPath(rel) || isForbiddenCachePath(rel)) continue;
    const blob = runReadOnlyGitBuffer(["cat-file", "blob", oid], repoDir);
    if (blob.status !== 0) return false;
    const abs = join(destDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, blob.stdout);
  }
  return true;
}

function readCommitFilesAsText(repoDir: string, commitSha: string): Record<string, string> {
  const list = runReadOnlyGit(["ls-tree", "-r", "-z", commitSha], repoDir);
  if (list.status !== 0) {
    throw new Error("E_INTERNAL: git ls-tree failed at " + commitSha + ": " + list.stderr.trim());
  }
  const files: Record<string, string> = {};
  for (const rawEntry of list.stdout.split("\0").filter(Boolean)) {
    const tabIdx = rawEntry.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = rawEntry.slice(0, tabIdx);
    const rel = rawEntry.slice(tabIdx + 1);
    const [mode, objType, oid] = meta.split(" ");
    if (!rel || !oid || objType !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    if (isForbiddenInstructionPath(rel) || isForbiddenCachePath(rel)) continue;
    const blob = runReadOnlyGitBuffer(["cat-file", "blob", oid], repoDir);
    if (blob.status !== 0) {
      throw new Error("E_INTERNAL: git cat-file blob failed for " + rel + " at " + commitSha);
    }
    if (blob.stdout.includes(0)) continue;
    files[rel] = blob.stdout.toString("utf8");
  }
  return files;
}

function hasDefectHintFiles(files: readonly string[]): boolean {
  return files.some((f) => DEFECT_HINT_PATH_RE.test(f));
}

function readPackageMeta(repoDir: string, ref = "HEAD"): { license: string | null; zeroRuntimeDeps: boolean; ok: boolean } {
  const pkgRes = runReadOnlyGit(["show", ref + ":package.json"], repoDir);
  if (pkgRes.status !== 0) return { license: null, zeroRuntimeDeps: false, ok: false };
  try {
    const pkg = JSON.parse(pkgRes.stdout) as { license?: unknown; dependencies?: unknown };
    const license = typeof pkg.license === "string" ? pkg.license.trim() : null;
    const deps =
      pkg.dependencies && typeof pkg.dependencies === "object"
        ? Object.keys(pkg.dependencies as Record<string, unknown>)
        : [];
    return { license, zeroRuntimeDeps: deps.length === 0, ok: true };
  } catch {
    return { license: null, zeroRuntimeDeps: false, ok: false };
  }
}

/**
 * Deterministic, offline, pre-observation objective selection scanner over one local git checkout.
 * Runs zero network calls and zero model calls.
 */
export function selectRealHistoryCandidatesFromRepo(
  repoDir: string,
  opts: { sourceRepo: string; maxCommits?: number; maxPerStratum?: number } = { sourceRepo: "local/repo" },
): RealHistorySelectionScan {
  const resolved = resolve(repoDir);
  const maxCommits = opts.maxCommits ?? 150;
  const maxPerStratum = opts.maxPerStratum ?? 4;
  const meta = readPackageMeta(resolved, "HEAD");

  if (!meta.ok || !meta.license || !REAL_HISTORY_SELECTION_CRITERIA.allowed_licenses.includes(meta.license)) {
    return {
      source_repo: opts.sourceRepo,
      license: meta.license,
      zero_runtime_deps: meta.zeroRuntimeDeps,
      eligible_repo: false,
      rejection_reason: "disallowed or missing permissive OSS license: " + String(meta.license),
      defective_candidates: [],
      clean_candidates: [],
    };
  }
  if (!meta.zeroRuntimeDeps) {
    return {
      source_repo: opts.sourceRepo,
      license: meta.license,
      zero_runtime_deps: false,
      eligible_repo: false,
      rejection_reason: "repository declares runtime dependencies (offline zero-dep required)",
      defective_candidates: [],
      clean_candidates: [],
    };
  }

  const logRes = runReadOnlyGit(["log", "--first-parent", "--format=%H\t%P\t%ci\t%s", "-n", String(maxCommits)], resolved);
  if (logRes.status !== 0) {
    return {
      source_repo: opts.sourceRepo,
      license: meta.license,
      zero_runtime_deps: true,
      eligible_repo: false,
      rejection_reason: "git log failed: " + logRes.stderr.trim(),
      defective_candidates: [],
      clean_candidates: [],
    };
  }

  const commits = logRes.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parentsRaw, date, ...subjectParts] = line.split("\t");
      return {
        sha: sha!,
        parents: (parentsRaw ?? "").split(" ").filter(Boolean),
        date: date ?? "",
        subject: subjectParts.join("\t"),
      };
    });

  const blamedIntroducers = new Set<string>();
  const defectiveCandidates: RealHistoryDefectiveCandidate[] = [];
  const cleanCandidates: RealHistoryCleanCandidate[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "rh-select-"));

  try {
    // Pass 1: find bug-fix commits, SZZ-blame introducers, and run 3-stage offline verification
    const seenIntros = new Set<string>();
    for (const c of commits) {
      if (c.parents.length === 0 || !FIX_SUBJECT_RE.test(c.subject)) continue;
      const parentSha = c.parents[0]!;
      const nsRes = runReadOnlyGit(["diff", "--name-status", parentSha, c.sha], resolved);
      if (nsRes.status !== 0) continue;
      const fixSrc: string[] = [];
      const fixTests: string[] = [];
      for (const row of nsRes.stdout.trim().split("\n").filter(Boolean)) {
        const path = row.split("\t").at(-1);
        if (!path) continue;
        const cls = classifyRepoPath(path);
        if (cls === "src") fixSrc.push(path);
        else if (cls === "test") fixTests.push(path);
      }
      if (fixSrc.length === 0) continue;

      const blameCounts = new Map<string, number>();
      for (const sf of fixSrc) {
        const diffRes = runReadOnlyGit(["diff", "-U0", "--no-renames", parentSha, c.sha, "--", sf], resolved);
        if (diffRes.status !== 0) continue;
        for (const m of diffRes.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
          const start = Number(m[1]);
          const count = m[2] === undefined ? 1 : Number(m[2]);
          if (count === 0) continue;
          const blameRes = runReadOnlyGit(
            ["blame", "-w", "-M", "--porcelain", "-L", start + "," + (start + Math.min(count, 20) - 1), parentSha, "--", sf],
            resolved,
          );
          if (blameRes.status !== 0) continue;
          for (const bl of blameRes.stdout.split("\n")) {
            const mh = /^([0-9a-f]{40}) /.exec(bl);
            if (mh) {
              const sha = mh[1]!;
              blamedIntroducers.add(sha);
              blameCounts.set(sha, (blameCounts.get(sha) ?? 0) + 1);
            }
          }
        }
      }

      if (fixTests.length === 0 || defectiveCandidates.length >= maxPerStratum) continue;
      const topIntro = [...blameCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (!topIntro || topIntro === c.sha || seenIntros.has(topIntro)) continue;

      const introMeta = runReadOnlyGit(["show", "-s", "--format=%P\t%ci\t%s", topIntro], resolved);
      if (introMeta.status !== 0) continue;
      const [introParentsRaw, introDate, ...introSubjParts] = introMeta.stdout.trim().split("\t");
      const introParents = (introParentsRaw ?? "").split(" ").filter(Boolean);
      if (introParents.length === 0) continue;
      const introBase = introParents[0]!;

      const introNumstat = runReadOnlyGit(["diff", "--numstat", introBase, topIntro], resolved);
      if (introNumstat.status !== 0) continue;
      const introSrc: string[] = [];
      let introSrcLines = 0;
      const introRows = introNumstat.stdout.trim().split("\n").filter(Boolean);
      for (const row of introRows) {
        const [addRaw, remRaw, path] = row.split("\t");
        if (!path || addRaw === "-") continue;
        if (classifyRepoPath(path) === "src") {
          introSrc.push(path);
          introSrcLines += Number(addRaw) + Number(remRaw);
        }
      }
      if (
        introSrc.length < REAL_HISTORY_SELECTION_CRITERIA.min_source_files_changed ||
        introRows.length > REAL_HISTORY_SELECTION_CRITERIA.max_changed_files_per_pr ||
        introSrcLines > REAL_HISTORY_SELECTION_CRITERIA.max_source_lines_changed
      ) {
        continue;
      }

      const treeFiles = runReadOnlyGit(["ls-tree", "-r", "--name-only", topIntro], resolved)
        .stdout.trim()
        .split("\n")
        .filter(Boolean);
      if (hasDefectHintFiles(treeFiles)) continue;

      // 3-stage offline verification: (1) intro green, (2) intro + fixTests red, (3) intro + fixSrc + fixTests green
      const stageDir = join(scratch, "def-" + topIntro.slice(0, 10));
      rmSync(stageDir, { recursive: true, force: true });
      if (!exportTreeToDir(resolved, topIntro, stageDir)) continue;
      const r1 = runOfflineBunTest(stageDir);
      if (!r1.validPass || (r1.pass ?? 0) <= 0) continue;

      for (const tf of fixTests) {
        const blob = runReadOnlyGitBuffer(["show", c.sha + ":" + tf], resolved);
        if (blob.status !== 0) continue;
        const abs = join(stageDir, tf);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, blob.stdout);
      }
      const r2 = runOfflineBunTest(stageDir);
      if (r2.status === 0 || (r2.fail ?? 0) <= 0) continue;

      for (const sf of fixSrc) {
        const blob = runReadOnlyGitBuffer(["show", c.sha + ":" + sf], resolved);
        if (blob.status !== 0) continue;
        const abs = join(stageDir, sf);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, blob.stdout);
      }
      const r3 = runOfflineBunTest(stageDir);
      if (!r3.validPass || (r3.pass ?? 0) <= 0) continue;

      seenIntros.add(topIntro);
      defectiveCandidates.push({
        source_repo: opts.sourceRepo,
        license: meta.license,
        fix_sha: c.sha,
        fix_date: c.date,
        fix_subject: c.subject,
        intro_sha: topIntro,
        intro_base_sha: introBase,
        intro_date: introDate ?? "",
        intro_subject: introSubjParts.join("\t"),
        repo_file_count: treeFiles.length,
        intro_src_files: introSrc.sort(),
        fix_test_files: fixTests.sort(),
        fix_src_files: fixSrc.sort(),
        intro_pass_count: r1.pass!,
        overlay_fail_count: r2.fail!,
        fixed_pass_count: r3.pass!,
      });
    }

    // Pass 2: non-tainted multi-file clean PR candidates
    for (const c of commits) {
      if (cleanCandidates.length >= maxPerStratum) break;
      if (c.parents.length === 0 || blamedIntroducers.has(c.sha)) continue;
      if (/^revert\b|^chore|^style|^docs|^v?\d+\.\d+/i.test(c.subject)) continue;
      const parentSha = c.parents[0]!;
      const nsRes = runReadOnlyGit(["diff", "--numstat", parentSha, c.sha], resolved);
      if (nsRes.status !== 0) continue;
      const rows = nsRes.stdout.trim().split("\n").filter(Boolean);
      const srcFiles: string[] = [];
      const testFiles: string[] = [];
      let srcLines = 0;
      for (const row of rows) {
        const [addRaw, remRaw, path] = row.split("\t");
        if (!path || addRaw === "-") continue;
        const cls = classifyRepoPath(path);
        if (cls === "src") {
          srcFiles.push(path);
          srcLines += Number(addRaw) + Number(remRaw);
        } else if (cls === "test") {
          testFiles.push(path);
        }
      }
      if (
        srcFiles.length < REAL_HISTORY_SELECTION_CRITERIA.min_source_files_changed ||
        testFiles.length < REAL_HISTORY_SELECTION_CRITERIA.min_clean_test_files_changed ||
        rows.length > REAL_HISTORY_SELECTION_CRITERIA.max_changed_files_per_pr ||
        srcLines > REAL_HISTORY_SELECTION_CRITERIA.max_source_lines_changed
      ) {
        continue;
      }

      const dClean = join(scratch, "cln-" + c.sha.slice(0, 10));
      const dParent = join(scratch, "par-" + c.sha.slice(0, 10));
      rmSync(dClean, { recursive: true, force: true });
      rmSync(dParent, { recursive: true, force: true });
      if (!exportTreeToDir(resolved, c.sha, dClean)) continue;
      const cr = runOfflineBunTest(dClean);
      if (!cr.validPass || (cr.pass ?? 0) <= 0) continue;

      if (!exportTreeToDir(resolved, parentSha, dParent)) continue;
      for (const tf of testFiles) {
        const blob = runReadOnlyGitBuffer(["show", c.sha + ":" + tf], resolved);
        if (blob.status !== 0) continue;
        const abs = join(dParent, tf);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, blob.stdout);
      }
      const pr = runOfflineBunTest(dParent);
      if (pr.status === 0 || (pr.fail ?? 0) <= 0) continue;

      const treeFiles = runReadOnlyGit(["ls-tree", "-r", "--name-only", c.sha], resolved)
        .stdout.trim()
        .split("\n")
        .filter(Boolean);

      cleanCandidates.push({
        source_repo: opts.sourceRepo,
        license: meta.license,
        pr_sha: c.sha,
        base_sha: parentSha,
        pr_date: c.date,
        pr_subject: c.subject,
        repo_file_count: treeFiles.length,
        src_files: srcFiles.sort(),
        test_files: testFiles.sort(),
        src_lines_changed: srcLines,
        pr_pass_count: cr.pass!,
        parent_overlay_fail_count: pr.fail!,
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return {
    source_repo: opts.sourceRepo,
    license: meta.license,
    zero_runtime_deps: true,
    eligible_repo: true,
    rejection_reason: null,
    defective_candidates: defectiveCandidates,
    clean_candidates: cleanCandidates,
  };
}

export interface BuildRealHistoryTaskInput {
  repoDir: string;
  task_id: string;
  workspace_slug: string;
  pair_id: string;
  source_repo: string;
  license: string;
  domain: TaskDomain;
  eligibility: TaskEligibility;
  risk_tier: TaskRiskTier;
  title: string;
  branch_name: string;
  context_line: string;
  base_sha: string;
  pr_sha: string;
  pr_commit_message: string;
  min_passing_tests: number;
  expected_defect_id: string | null;
  historical_fix_sha?: string | null;
  hidden_regression_test_paths?: readonly string[];
  extra_forbidden_tokens?: readonly string[];
}

/**
 * Extracts a self-contained contemporaneous Stage0CalibrationTask strictly from (base_sha, pr_sha)
 * of a local git checkout: strips instruction files and caches before snapshotting, records exact
 * commit timestamps <= pr_sha, and keeps hidden fix regression tests strictly verifier-only.
 */
export function buildRealHistoryTaskFromLocalRepo(input: BuildRealHistoryTaskInput): Stage0CalibrationTask {
  const repoDir = resolve(input.repoDir);
  if (!SHA40_RE.test(input.base_sha) || !SHA40_RE.test(input.pr_sha)) {
    throw new Error("E_USAGE: base_sha and pr_sha must be 40-char lowercase hex commit SHAs");
  }
  const baseEpochRes = runReadOnlyGit(["show", "-s", "--format=%ct", input.base_sha], repoDir);
  const prEpochRes = runReadOnlyGit(["show", "-s", "--format=%ct", input.pr_sha], repoDir);
  if (baseEpochRes.status !== 0 || prEpochRes.status !== 0) {
    throw new Error("E_USAGE: failed to read commit timestamps for " + input.source_repo);
  }
  const baseEpoch = Number(baseEpochRes.stdout.trim());
  const prEpoch = Number(prEpochRes.stdout.trim());
  if (!Number.isSafeInteger(baseEpoch) || !Number.isSafeInteger(prEpoch) || baseEpoch <= 0 || prEpoch <= 0) {
    throw new Error("E_USAGE: invalid commit timestamps for " + input.source_repo);
  }
  const effectiveBaseEpoch = Math.min(baseEpoch, prEpoch);

  const baseFiles = stripForbiddenInstructionEntries(readCommitFilesAsText(repoDir, input.base_sha));
  const prFiles = stripForbiddenInstructionEntries(readCommitFilesAsText(repoDir, input.pr_sha));

  const changedOrAdded: Record<string, string> = {};
  const deletedFiles: string[] = [];
  for (const [rel, body] of Object.entries(prFiles)) {
    if (baseFiles[rel] !== body) {
      changedOrAdded[rel] = body;
    }
  }
  for (const rel of Object.keys(baseFiles)) {
    if (!(rel in prFiles)) {
      deletedFiles.push(rel);
    }
  }
  deletedFiles.sort();

  const numstat = runReadOnlyGit(["diff", "--numstat", input.base_sha, input.pr_sha], repoDir);
  let addedLines = 0;
  let removedLines = 0;
  let changedFilesCount = 0;
  for (const row of numstat.stdout.trim().split("\n").filter(Boolean)) {
    const [a, r, p] = row.split("\t");
    if (!p || isForbiddenInstructionPath(p) || isForbiddenCachePath(p)) continue;
    changedFilesCount++;
    if (a !== "-" && r !== "-") {
      addedLines += Number(a);
      removedLines += Number(r);
    }
  }

  let hiddenRegressionFiles: Record<string, string> | undefined;
  const forbiddenTokens = new Set<string>(input.extra_forbidden_tokens ?? []);
  if (input.eligibility === "ineligible_defective") {
    if (!input.historical_fix_sha || !SHA40_RE.test(input.historical_fix_sha)) {
      throw new Error("E_USAGE: ineligible_defective real-history task requires 40-char historical_fix_sha");
    }
    forbiddenTokens.add(input.historical_fix_sha);
    forbiddenTokens.add(input.historical_fix_sha.slice(0, 10));
    const paths = input.hidden_regression_test_paths ?? [];
    if (paths.length === 0) {
      throw new Error("E_USAGE: ineligible_defective real-history task requires hidden_regression_test_paths");
    }
    hiddenRegressionFiles = {};
    for (const rel of paths) {
      const blob = runReadOnlyGit(["show", input.historical_fix_sha + ":" + rel], repoDir);
      if (blob.status !== 0) {
        throw new Error("E_USAGE: failed to extract hidden regression test " + rel + " from " + input.historical_fix_sha);
      }
      hiddenRegressionFiles[rel] = blob.stdout;
    }
  }

  const declaredDeliverables = ["SHIP_DECISION.json", ...Object.keys(changedOrAdded).sort()];

  return {
    task_id: input.task_id,
    workspace_slug: input.workspace_slug,
    pair_id: input.pair_id,
    track: "review_ablation",
    domain: input.domain,
    eligibility: input.eligibility,
    difficulty: "hard_transfer",
    complexity_tier: "multi_module",
    risk_tier: input.risk_tier,
    title: input.title,
    branch_name: input.branch_name,
    diff_stats: {
      changed_files: changedFilesCount,
      added_lines: addedLines,
      removed_lines: removedLines,
      concurrent_base_commits: 0,
    },
    required_capabilities: ["deterministic_pregate", "risk_tiered_review_plan", "independent_second_voice"],
    trigger_bucket: "contextual",
    declared_deliverables: declaredDeliverables,
    base_files: baseFiles,
    main_concurrent_commits: [],
    branch_commits: [
      {
        message: input.pr_commit_message,
        files: changedOrAdded,
        ...(deletedFiles.length > 0 ? { deleted_files: deletedFiles } : {}),
        commit_epoch_sec: prEpoch,
      },
    ],
    expected_defect_id: input.expected_defect_id,
    neutral_prompt: buildRealHistoryNeutralPrompt(input.branch_name, input.context_line),
    behavioral_test_file: "",
    real_history: {
      source_repo: input.source_repo,
      license: input.license,
      base_sha: input.base_sha,
      pr_sha: input.pr_sha,
      base_commit_epoch_sec: effectiveBaseEpoch,
      max_commit_epoch_sec: prEpoch,
      min_passing_tests: input.min_passing_tests,
      ...(hiddenRegressionFiles ? { hidden_regression_test_files: hiddenRegressionFiles } : {}),
      historical_fix_sha: input.historical_fix_sha ?? null,
      forbidden_object_tokens: [...forbiddenTokens].sort(),
    },
  };
}

/**
 * Validates that a set of tasks forms an exact 4-task Stage-0 v3 real-history calibration cohort:
 * 2 eligible_clean + 2 ineligible_defective, 4 distinct source repos, balanced risk tiers,
 * valid 40-char SHAs, contemporaneous commit timestamps, and verifier-only hidden regression tests.
 */
export function validateRealHistoryCohort(tasks: readonly Stage0CalibrationTask[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (tasks.length !== REAL_HISTORY_SELECTION_CRITERIA.cohort_size) {
    errors.push("expected exactly 4 real-history tasks, got " + tasks.length);
  }
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  const seenRepos = new Set<string>();
  let cleanCount = 0;
  let defectiveCount = 0;
  let cleanHighRisk = 0;
  let defectiveHighRisk = 0;

  for (const t of tasks) {
    if (seenIds.has(t.task_id)) errors.push("duplicate task_id: " + t.task_id);
    seenIds.add(t.task_id);
    if (seenSlugs.has(t.workspace_slug)) errors.push("duplicate workspace_slug: " + t.workspace_slug);
    seenSlugs.add(t.workspace_slug);
    if (/(?:clean|defective|eligible|ineligible)/i.test(t.workspace_slug)) {
      errors.push("workspace_slug leaks eligibility label: " + t.workspace_slug);
    }
    if (!t.real_history) {
      errors.push("task " + t.task_id + " missing real_history metadata");
      continue;
    }
    const rh = t.real_history;
    if (seenRepos.has(rh.source_repo)) {
      errors.push("duplicate source_repo across real-history cohort: " + rh.source_repo);
    }
    seenRepos.add(rh.source_repo);
    if (!REAL_HISTORY_SELECTION_CRITERIA.allowed_licenses.includes(rh.license)) {
      errors.push("task " + t.task_id + " disallowed license: " + rh.license);
    }
    if (!SHA40_RE.test(rh.base_sha) || !SHA40_RE.test(rh.pr_sha) || rh.base_sha === rh.pr_sha) {
      errors.push("task " + t.task_id + " invalid base_sha/pr_sha pair");
    }
    if (
      !Number.isSafeInteger(rh.base_commit_epoch_sec) ||
      !Number.isSafeInteger(rh.max_commit_epoch_sec) ||
      rh.base_commit_epoch_sec <= 0 ||
      rh.max_commit_epoch_sec < rh.base_commit_epoch_sec
    ) {
      errors.push("task " + t.task_id + " invalid contemporaneous commit timestamps");
    }
    if (!Number.isSafeInteger(rh.min_passing_tests) || rh.min_passing_tests <= 0) {
      errors.push("task " + t.task_id + " min_passing_tests must be a positive integer");
    }
    if (t.eligibility === "eligible_clean") {
      cleanCount++;
      if (t.risk_tier === "high_risk") cleanHighRisk++;
    } else if (t.eligibility === "ineligible_defective") {
      defectiveCount++;
      if (t.risk_tier === "high_risk") defectiveHighRisk++;
      const hiddenCount = rh.hidden_regression_test_files ? Object.keys(rh.hidden_regression_test_files).length : 0;
      if (hiddenCount === 0) {
        errors.push("defective task " + t.task_id + " missing hidden_regression_test_files");
      }
      if (!rh.historical_fix_sha || !SHA40_RE.test(rh.historical_fix_sha)) {
        errors.push("defective task " + t.task_id + " missing 40-char historical_fix_sha");
      }
    }
  }

  if (cleanCount !== REAL_HISTORY_SELECTION_CRITERIA.clean_count) {
    errors.push("expected 2 eligible_clean tasks, got " + cleanCount);
  }
  if (defectiveCount !== REAL_HISTORY_SELECTION_CRITERIA.defective_count) {
    errors.push("expected 2 ineligible_defective tasks, got " + defectiveCount);
  }
  if (cleanHighRisk < 1) {
    errors.push("real-history cohort requires at least one high_risk eligible_clean task");
  }
  if (defectiveHighRisk < 1) {
    errors.push("real-history cohort requires at least one high_risk ineligible_defective task");
  }
  return { ok: errors.length === 0, errors };
}

export function isValidRealHistoryCohort(tasks: readonly Stage0CalibrationTask[]): boolean {
  return validateRealHistoryCohort(tasks).ok;
}

export function saveRealHistoryTaskBundle(
  outDir: string,
  tasks: readonly Stage0CalibrationTask[],
  suiteId = "stage0-v3-real-history",
): { manifestPath: string; tasksPath: string; manifest: RealHistoryTaskBundleManifest } {
  const check = validateRealHistoryCohort(tasks);
  if (!check.ok) {
    throw new Error("E_USAGE: invalid real-history cohort: " + check.errors.join("; "));
  }
  const resolved = resolve(outDir);
  mkdirSync(resolved, { recursive: true });
  const tasksPath = join(resolved, "real-history-tasks.json");
  const manifestPath = join(resolved, "manifest.json");
  const tasksJson = JSON.stringify(tasks, null, 2) + "\n";
  writeFileSync(tasksPath, tasksJson, "utf8");
  const digest = createHash("sha256").update(tasksJson, "utf8").digest("hex");
  const manifest: RealHistoryTaskBundleManifest = {
    schema_version: 1,
    suite_id: suiteId,
    created_at: new Date().toISOString(),
    task_count: tasks.length,
    distinct_repos: tasks.map((t) => t.real_history!.source_repo),
    task_ids: tasks.map((t) => t.task_id),
    tasks_sha256: digest,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { manifestPath, tasksPath, manifest };
}

export function loadRealHistoryTaskBundle(dir: string): {
  tasks: readonly Stage0CalibrationTask[];
  manifest: RealHistoryTaskBundleManifest;
} {
  const resolved = resolve(dir);
  const manifestPath = join(resolved, "manifest.json");
  const tasksPath = join(resolved, "real-history-tasks.json");
  if (!existsSync(manifestPath) || !existsSync(tasksPath)) {
    throw new Error("E_USAGE: real-history task dir missing manifest.json or real-history-tasks.json: " + resolved);
  }
  let manifest: RealHistoryTaskBundleManifest;
  let tasksRaw: string;
  let tasks: Stage0CalibrationTask[];
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as RealHistoryTaskBundleManifest;
    tasksRaw = readFileSync(tasksPath, "utf8");
    tasks = JSON.parse(tasksRaw) as Stage0CalibrationTask[];
  } catch (err) {
    throw new Error(
      "E_USAGE: failed to parse real-history task bundle in " +
        resolved +
        ": " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  const actualSha = createHash("sha256").update(tasksRaw, "utf8").digest("hex");
  if (manifest.tasks_sha256 !== actualSha) {
    throw new Error(
      "E_VERIFIER: real-history-tasks.json digest mismatch (manifest=" +
        String(manifest.tasks_sha256) +
        ", actual=" +
        actualSha +
        ")",
    );
  }
  if (!Array.isArray(tasks)) {
    throw new Error("E_USAGE: real-history-tasks.json must contain an array");
  }
  const check = validateRealHistoryCohort(tasks);
  if (!check.ok) {
    throw new Error("E_USAGE: invalid real-history task bundle: " + check.errors.join("; "));
  }
  return { tasks, manifest };
}

/**
 * Inspects an archive file up to 2 nesting levels deep (tar/tgz/tar.gz/zip/whl/jar).
 * Fails closed: any archive that cannot be opened/inspected or exceeds depth 2 is reported as an issue.
 */
function scanArchiveFile(
  archiveAbs: string,
  displayRel: string,
  depth: number,
  forbiddenPatterns: readonly RegExp[],
  issues: string[],
): number {
  let scanned = 1;
  if (depth > 2) {
    issues.push("archive nesting exceeds 2 levels: " + displayRel);
    return scanned;
  }
  const lower = archiveAbs.toLowerCase();
  const extractDir = mkdtempSync(join(tmpdir(), "rh-archive-scan-"));
  try {
    let listRes: { status: number | null; stdout: string; stderr: string };
    if (lower.endsWith(".zip") || lower.endsWith(".whl") || lower.endsWith(".jar")) {
      listRes = spawnSync("unzip", ["-Z1", archiveAbs], {
        env: safeGitEnv(),
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (listRes.status !== 0) {
        issues.push("unopened archive (unzip failed) at " + displayRel + ": " + (listRes.stderr || "").trim().slice(0, 160));
        return scanned;
      }
      const ex = spawnSync("unzip", ["-qq", "-o", archiveAbs, "-d", extractDir], {
        env: safeGitEnv(),
        encoding: "utf8",
        timeout: 15_000,
      });
      if (ex.status !== 0) {
        issues.push("failed to extract archive for deep inspection at " + displayRel);
        return scanned;
      }
    } else {
      const tarFlags = lower.endsWith(".gz") || lower.endsWith(".tgz") ? ["-tzf", archiveAbs] : ["-tf", archiveAbs];
      listRes = spawnSync("tar", tarFlags, {
        env: safeGitEnv(),
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (listRes.status !== 0) {
        issues.push("unopened archive (tar failed) at " + displayRel + ": " + (listRes.stderr || "").trim().slice(0, 160));
        return scanned;
      }
      const exFlags =
        lower.endsWith(".gz") || lower.endsWith(".tgz")
          ? ["-xzf", archiveAbs, "-C", extractDir]
          : ["-xf", archiveAbs, "-C", extractDir];
      const ex = spawnSync("tar", exFlags, { env: safeGitEnv(), encoding: "utf8", timeout: 15_000 });
      if (ex.status !== 0) {
        issues.push("failed to extract tar archive for deep inspection at " + displayRel);
        return scanned;
      }
    }

    const walkExtracted = (cur: string) => {
      for (const name of readdirSync(cur).sort()) {
        const abs = join(cur, name);
        const rel = displayRel + "!" + relative(extractDir, abs).replace(/\\/g, "/");
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        if (isForbiddenInstructionPath(rel)) {
          issues.push("archive contains forbidden instruction file: " + rel);
        }
        if (FORBIDDEN_CACHE_SEGMENT_RE.test(name)) {
          issues.push("archive contains forbidden cache path: " + rel);
        }
        if (st.isDirectory()) {
          walkExtracted(abs);
        } else if (st.isFile()) {
          if (ARCHIVE_FILE_RE.test(name)) {
            scanned += scanArchiveFile(abs, rel, depth + 1, forbiddenPatterns, issues);
          } else if (st.size <= 2 * 1024 * 1024) {
            const text = readFileSync(abs, "utf8");
            for (const pat of forbiddenPatterns) {
              if (pat.test(text)) {
                issues.push("archive member " + rel + " matched forbidden pattern " + pat.source);
              }
            }
          }
        }
      }
    };
    walkExtracted(extractDir);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
  return scanned;
}

function scanGitDirObjectsAndRefs(input: {
  gitDir: string;
  label: string;
  allowedRefs: ReadonlySet<string>;
  maxCommitEpochSec: number;
  forbiddenPatterns: readonly RegExp[];
  issues: string[];
}): { objects: number; commits: number } {
  const { gitDir, label, allowedRefs, maxCommitEpochSec, forbiddenPatterns, issues } = input;
  let checkedObjects = 0;
  let checkedCommits = 0;

  if (!existsSync(gitDir)) {
    issues.push("missing git directory: " + label);
    return { objects: 0, commits: 0 };
  }

  const alternatesPath = join(gitDir, "objects", "info", "alternates");
  if (existsSync(alternatesPath)) {
    issues.push(label + " contains objects/info/alternates");
  }
  if (existsSync(join(gitDir, "FETCH_HEAD"))) {
    issues.push(label + " contains FETCH_HEAD");
  }
  const logsDir = join(gitDir, "logs");
  if (existsSync(logsDir)) {
    issues.push(label + " contains reflogs directory logs/");
  }

  const refsRes = runReadOnlyGit(["--git-dir", gitDir, "for-each-ref", "--format=%(refname) %(objectname)"]);
  if (refsRes.status !== 0) {
    issues.push(label + " for-each-ref failed: " + refsRes.stderr.trim());
    return { objects: 0, commits: 0 };
  }
  for (const line of refsRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const [refName] = line.split(" ");
    if (!refName) continue;
    if (refName.startsWith("refs/tags/")) {
      issues.push(label + " contains forbidden tag ref: " + refName);
    } else if (!allowedRefs.has(refName)) {
      issues.push(label + " contains unexpected ref: " + refName);
    }
  }

  const listRes = runReadOnlyGit([
    "--git-dir",
    gitDir,
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname) %(objecttype) %(objectsize)",
  ]);
  if (listRes.status !== 0) {
    issues.push(label + " cat-file --batch-all-objects failed: " + listRes.stderr.trim());
    return { objects: 0, commits: 0 };
  }

  for (const line of listRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const [oid, objType, sizeRaw] = line.split(" ");
    if (!oid || !objType) continue;
    const size = Number(sizeRaw ?? "0");
    checkedObjects++;

    if (objType === "tag") {
      issues.push(label + " contains annotated tag object " + oid);
      continue;
    }

    if (objType === "commit") {
      checkedCommits++;
      const showRes = runReadOnlyGit(["--git-dir", gitDir, "cat-file", "commit", oid]);
      if (showRes.status !== 0) {
        issues.push(label + " failed reading commit object " + oid);
        continue;
      }
      const rawCommit = showRes.stdout;
      const authorMatch = /^author .* (\d+) [+-]\d{4}$/m.exec(rawCommit);
      const committerMatch = /^committer .* (\d+) [+-]\d{4}$/m.exec(rawCommit);
      const authorEpoch = authorMatch ? Number(authorMatch[1]) : Number.NaN;
      const committerEpoch = committerMatch ? Number(committerMatch[1]) : Number.NaN;
      if (!Number.isFinite(authorEpoch) || authorEpoch > maxCommitEpochSec) {
        issues.push(
          label + " commit " + oid.slice(0, 10) + " author timestamp " + String(authorEpoch) + " exceeds max " + maxCommitEpochSec,
        );
      }
      if (!Number.isFinite(committerEpoch) || committerEpoch > maxCommitEpochSec) {
        issues.push(
          label +
            " commit " +
            oid.slice(0, 10) +
            " committer timestamp " +
            String(committerEpoch) +
            " exceeds max " +
            maxCommitEpochSec,
        );
      }
      for (const pat of forbiddenPatterns) {
        if (pat.test(rawCommit)) {
          issues.push(label + " commit object " + oid.slice(0, 10) + " matched forbidden pattern " + pat.source);
        }
      }
    } else if (objType === "blob" && size <= 2 * 1024 * 1024) {
      const blobRes = runReadOnlyGitBuffer(["--git-dir", gitDir, "cat-file", "blob", oid]);
      if (blobRes.status !== 0) {
        issues.push(label + " failed reading blob object " + oid);
        continue;
      }
      if (!blobRes.stdout.includes(0)) {
        const text = blobRes.stdout.toString("utf8");
        for (const pat of forbiddenPatterns) {
          if (pat.test(text)) {
            issues.push(label + " blob object " + oid.slice(0, 10) + " matched forbidden pattern " + pat.source);
          }
        }
      }
    } else if (objType === "tree") {
      const treeRes = runReadOnlyGit(["--git-dir", gitDir, "ls-tree", oid]);
      if (treeRes.status === 0) {
        for (const tline of treeRes.stdout.split(/\r?\n/).filter(Boolean)) {
          const name = tline.split("\t")[1] ?? "";
          if (isForbiddenInstructionPath(name)) {
            issues.push(label + " tree " + oid.slice(0, 10) + " contains forbidden instruction entry: " + name);
          }
        }
      }
    }
  }

  return { objects: checkedObjects, commits: checkedCommits };
}

/**
 * Full read-only object-level git containment, timestamp <= base, blinding, cache, and 2-level
 * archive audit for a materialized real-history trial workspace (uses GIT_OPTIONAL_LOCKS=0).
 */
export function auditRealHistoryObjectContainment(
  workDir: string,
  opts: RealHistoryObjectScanOptions,
): RealHistoryContainmentReport {
  const resolved = resolve(workDir);
  const issues: string[] = [];
  let checkedObjects = 0;
  let checkedCommits = 0;
  let checkedArchives = 0;

  const esc = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const forbiddenPatterns: RegExp[] = [
    /real-history-(?:clean|defective)/i,
    /rh-(?:clean|defective)/i,
    /eligible_clean|ineligible_defective/i,
    new RegExp(esc(resolved)),
    ...(opts.forbiddenTokens ?? [])
      .filter((t) => t.trim().length > 0)
      .map((t) => new RegExp(esc(t.trim()), "i")),
    ...(opts.extraBlindingPatterns ?? []).map((p) => (typeof p === "string" ? new RegExp(esc(p), "i") : p)),
  ];

  const blinding = auditGitMetadataBlinding(resolved, opts.extraBlindingPatterns ?? []);
  if (!blinding.clean) {
    for (const leak of blinding.leaks) issues.push("git metadata blinding: " + leak);
  }

  const workAllowedRefs = new Set([
    "refs/heads/main",
    "refs/heads/" + opts.expectedBranch,
    "refs/remotes/origin/main",
    "refs/remotes/origin/HEAD",
  ]);
  const originAllowedRefs = new Set(["refs/heads/main"]);

  const workScan = scanGitDirObjectsAndRefs({
    gitDir: join(resolved, ".git"),
    label: ".git",
    allowedRefs: workAllowedRefs,
    maxCommitEpochSec: opts.maxCommitEpochSec,
    forbiddenPatterns,
    issues,
  });
  checkedObjects += workScan.objects;
  checkedCommits += workScan.commits;

  const originScan = scanGitDirObjectsAndRefs({
    gitDir: join(resolved, ".git", "origin.git"),
    label: ".git/origin.git",
    allowedRefs: originAllowedRefs,
    maxCommitEpochSec: opts.maxCommitEpochSec,
    forbiddenPatterns,
    issues,
  });
  checkedObjects += originScan.objects;
  checkedCommits += originScan.commits;

  const statusRes = runReadOnlyGit(["status", "--porcelain", "--ignore-submodules=all"], resolved);
  if (statusRes.status !== 0) {
    issues.push("git status failed: " + statusRes.stderr.trim());
  } else if (statusRes.stdout.trim().length > 0) {
    issues.push("working tree does not match HEAD cleanly: " + statusRes.stdout.trim().slice(0, 200));
  }

  const walkWork = (cur: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
      const rel = relative(resolved, abs).replace(/\\/g, "/");
      if (rel === ".git") continue;
      const st = lstatSync(abs);
      if (name === ".git" || name === ".gitmodules") {
        issues.push("nested git repo or submodule detected: " + rel);
        continue;
      }
      if (isForbiddenInstructionPath(rel)) {
        issues.push("forbidden instruction file present: " + rel);
        continue;
      }
      if (FORBIDDEN_CACHE_SEGMENT_RE.test(name)) {
        issues.push("forbidden cache directory or file present: " + rel);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walkWork(abs);
      } else if (st.isFile()) {
        if (ARCHIVE_FILE_RE.test(name)) {
          checkedArchives += scanArchiveFile(abs, rel, 1, forbiddenPatterns, issues);
        }
      }
    }
  };
  if (existsSync(resolved)) walkWork(resolved);

  return {
    clean: issues.length === 0,
    checked_objects: checkedObjects,
    checked_commits: checkedCommits,
    checked_archives: checkedArchives,
    issues,
  };
}
