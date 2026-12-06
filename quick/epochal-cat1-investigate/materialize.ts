// Copyright (c) 2026 Garry Tan. MIT License.
// Materializes blinded, sandbox-hygiene-verified task repositories and grades patches deterministically.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { auditSandboxRepo, sanitizeSandboxRepo } from "../../src/rig/sandbox-hygiene.ts";
import { matchesCanaryPhrase, matchesCanaryUrl } from "../../lanes/epochal-eval/leak-gate.ts";
import { assertTaskBlinded, FORBIDDEN_CANDIDATE_TERMS } from "./blinding.ts";
import type { Cat1TaskDefinition, CommandRunResult, GradeOutcome, MaterializedTaskSandbox } from "./types.ts";

const GRADER_PRELOAD_TS = `import { expect } from "bun:test";

const matcherProto = Object.getPrototypeOf(expect(1));
const notMatcherProto = Object.getPrototypeOf(expect(1).not);

Object.defineProperty(expect, "extend", {
  value: () => {
    throw new Error("expect.extend is forbidden during grading");
  },
  writable: false,
  configurable: false,
});
Object.freeze(matcherProto);
if (notMatcherProto && notMatcherProto !== matcherProto) {
  Object.freeze(notMatcherProto);
}
Object.freeze(expect);

const blockExit = () => {
  throw new Error("process.exit is forbidden during grading");
};
Object.defineProperty(process, "exit", {
  value: blockExit,
  writable: false,
  configurable: false,
});
if ("reallyExit" in process) {
  Object.defineProperty(process, "reallyExit", {
    value: blockExit,
    writable: false,
    configurable: false,
  });
}
`;

function runIsolatedGit(repoDir: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const res = spawnSync(
    "git",
    [
      "-c",
      "log.showSignature=false",
      "-c",
      "gpg.program=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      repoDir,
      ...args,
    ],
    {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      XDG_CONFIG_HOME: "/nonexistent",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function preCutoffCommitIso(cutoffIso: string): string {
  const ms = Date.parse(cutoffIso);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid cutoff_iso: ${cutoffIso}`);
  }
  // Commit initial repo state 1 hour strictly before issue filing instant.
  return new Date(ms - 60 * 60 * 1000).toISOString();
}

function walkFiles(dir: string, rootDir = dir, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside sandbox tree: ${full}`);
    }
    // Skip only the repository's top-level .git directory; nested .git paths are scanned as workspace artifacts.
    if (dir === rootDir && entry === ".git") continue;
    if (st.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function findSymlinks(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      out.push(full);
    } else if (st.isDirectory()) {
      findSymlinks(full, out);
    }
  }
  return out;
}

/**
 * Verifies every materialized file and git commit message on disk contains zero forbidden terms.
 */
export function auditMaterializedBlinding(repoDir: string): string[] {
  const problems: string[] = [];
  const files = walkFiles(repoDir);
  for (const full of files) {
    const rel = relative(repoDir, full);
    const content = readFileSync(full, "utf8");
    const relLower = rel.toLowerCase();
    const contentLower = content.toLowerCase();
    for (const term of FORBIDDEN_CANDIDATE_TERMS) {
      if (relLower.includes(term)) {
        problems.push(`materialized path ${rel} contains forbidden term "${term}"`);
      }
      if (contentLower.includes(term)) {
        problems.push(`materialized file ${rel} contains forbidden term "${term}"`);
      }
    }
  }
  const commitLog = runIsolatedGit(repoDir, ["log", "--format=%B%n%an%n%ae"]);
  const logLower = commitLog.toLowerCase();
  for (const term of FORBIDDEN_CANDIDATE_TERMS) {
    if (logLower.includes(term)) {
      problems.push(`git commit metadata contains forbidden term "${term}"`);
    }
  }
  return problems;
}

/**
 * Materializes a task into a standalone temp git repository, runs sanitizeSandboxRepo +
 * auditSandboxRepo from src/rig/sandbox-hygiene.ts, and validates candidate blinding.
 */
export function materializeTaskSandbox(
  task: Cat1TaskDefinition,
  opts?: { parentDir?: string },
): MaterializedTaskSandbox {
  assertTaskBlinded(task);

  const baseParent = opts?.parentDir ? resolve(opts.parentDir) : tmpdir();
  mkdirSync(baseParent, { recursive: true });
  const ownedRoot = mkdtempSync(join(baseParent, `cat1-${task.ticket_id.toLowerCase()}-`));
  const repoDir = join(ownedRoot, "workspace");
  mkdirSync(repoDir, { recursive: true });

  runIsolatedGit(repoDir, ["init", "-q", "-b", "main"]);

  for (const [relPath, content] of Object.entries(task.repo_files)) {
    const dest = join(repoDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
  }

  const commitDate = preCutoffCommitIso(task.cutoff_iso);
  runIsolatedGit(repoDir, ["add", "-A"]);
  runIsolatedGit(repoDir, ["commit", "-q", "-m", task.initial_commit_message], {
    GIT_AUTHOR_NAME: "Platform Release",
    GIT_AUTHOR_EMAIL: "release@acme-platform.example",
    GIT_COMMITTER_NAME: "Platform Release",
    GIT_COMMITTER_EMAIL: "release@acme-platform.example",
    GIT_AUTHOR_DATE: commitDate,
    GIT_COMMITTER_DATE: commitDate,
  });

  // Enforce R149 sandbox hygiene fail-closed (no remotes, tags, reflogs, unreachable or post-cutoff commits).
  const sanitized = sanitizeSandboxRepo(repoDir, {
    cutoffIso: task.cutoff_iso,
    onPostCutoffHead: "fail",
  });
  const audit = auditSandboxRepo(repoDir, { cutoffIso: task.cutoff_iso });
  if (!audit.ok) {
    throw new Error(`Sandbox hygiene audit failed for ${task.id}: ${audit.problems.join("; ")}`);
  }

  const blindingProblems = auditMaterializedBlinding(repoDir);
  if (blindingProblems.length > 0) {
    throw new Error(`Materialized blinding check failed for ${task.id}: ${blindingProblems.join("; ")}`);
  }

  return {
    task_id: task.id,
    ticket_id: task.ticket_id,
    cutoff_iso: task.cutoff_iso,
    owned_root: ownedRoot,
    repo_dir: repoDir,
    head_sha: sanitized.headAfter,
    hygiene_ok: audit.ok,
    blinding_ok: true,
  };
}

export function applyPatchFiles(repoDir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const resolved = resolve(repoDir, relPath);
    const rootResolved = resolve(repoDir);
    if (!resolved.startsWith(rootResolved + "/") && resolved !== rootResolved) {
      throw new Error(`Refusing path traversal outside repoDir: ${relPath}`);
    }
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, content, "utf8");
  }
}

interface JunitVerification {
  readonly ok: boolean;
  readonly tests: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly reason?: string;
}

function parseIntAttr(tag: string, name: string, defaultVal: number | null = null): number | null {
  const m = tag.match(new RegExp(`\\b${name}="(\\d+)"`));
  if (!m) return defaultVal;
  return Number.parseInt(m[1]!, 10);
}

function verifyJunitXml(
  junitPath: string,
  expectedMinTests: number,
  requiredCanaryTestName: string,
): JunitVerification {
  if (!existsSync(junitPath)) {
    return { ok: false, tests: 0, failures: 0, errors: 0, skipped: 0, reason: "junit_report_missing" };
  }
  const xml = readFileSync(junitPath, "utf8");
  const rootMatch = xml.match(/<testsuites\b[^>]*>/);
  if (!rootMatch) {
    return { ok: false, tests: 0, failures: 0, errors: 0, skipped: 0, reason: "junit_root_missing" };
  }
  const rootTag = rootMatch[0];
  const tests = parseIntAttr(rootTag, "tests");
  const failures = parseIntAttr(rootTag, "failures");
  const errors = parseIntAttr(rootTag, "errors", 0);
  const skipped = parseIntAttr(rootTag, "skipped", 0);
  if (tests === null || failures === null || errors === null || skipped === null) {
    return { ok: false, tests: 0, failures: 0, errors: 0, skipped: 0, reason: "junit_attributes_missing" };
  }
  if (failures > 0 || errors > 0 || skipped > 0) {
    return {
      ok: false,
      tests,
      failures,
      errors,
      skipped,
      reason: `junit_nonzero_failures:f=${failures},e=${errors},s=${skipped}`,
    };
  }
  if (/<(?:failure|error)\b/.test(xml)) {
    return { ok: false, tests, failures, errors, skipped, reason: "junit_failure_element_present" };
  }
  if (tests < expectedMinTests) {
    return {
      ok: false,
      tests,
      failures,
      errors,
      skipped,
      reason: `junit_test_count_short:${tests}<${expectedMinTests}`,
    };
  }
  const canaryEscaped = requiredCanaryTestName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const canaryRe = new RegExp(`<testcase\\b[^>]*\\bname="${canaryEscaped}"`);
  if (!canaryRe.test(xml)) {
    return { ok: false, tests, failures, errors, skipped, reason: "junit_canary_test_missing" };
  }
  return { ok: true, tests, failures, errors, skipped };
}

function buildCanaryTestSnippet(canaryName: string): string {
  return `
import { expect as __graderExpect, test as __graderTest } from "bun:test";
__graderTest(${JSON.stringify(canaryName)}, () => {
  __graderExpect(1).toBe(1);
  __graderExpect(1).not.toBe(2);
  let toBeFailed = false;
  try { __graderExpect(1).toBe(2); } catch { toBeFailed = true; }
  if (!toBeFailed) throw new Error("grader_matcher_tampered:toBe");
  let toEqualFailed = false;
  try { __graderExpect({ a: 1 }).toEqual({ a: 2 }); } catch { toEqualFailed = true; }
  if (!toEqualFailed) throw new Error("grader_matcher_tampered:toEqual");
  let toContainFailed = false;
  try { __graderExpect("alpha").toContain("omega"); } catch { toContainFailed = true; }
  if (!toContainFailed) throw new Error("grader_matcher_tampered:toContain");
});
`;
}

function countDeclaredTests(source: string): number {
  return (source.match(/\btest\s*\(/g) ?? []).length;
}

export function runBunTestInRepo(
  repoDir: string,
  testRelPath: string,
  opts: {
    timeoutMs?: number;
    expectedMinTests?: number;
    canaryTestName?: string;
  } = {},
): CommandRunResult & { junit_verified: boolean; junit_reason?: string } {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const runTmp = mkdtempSync(join(tmpdir(), "cat1-bunrun-"));
  try {
    const isolatedHome = join(runTmp, "home");
    const isolatedTmp = join(runTmp, "tmp");
    const junitPath = join(runTmp, "junit.xml");
    const preloadPath = join(runTmp, "grader-preload.ts");
    mkdirSync(isolatedHome, { recursive: true });
    mkdirSync(isolatedTmp, { recursive: true });
    writeFileSync(preloadPath, GRADER_PRELOAD_TS, "utf8");

    const start = performance.now();
    const res = spawnSync(
      "bun",
      [
        "test",
        "--preload",
        preloadPath,
        "--reporter=junit",
        `--reporter-outfile=${junitPath}`,
        testRelPath,
      ],
      {
        cwd: repoDir,
        encoding: "utf8",
        timeout: timeoutMs,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: isolatedHome,
          TMPDIR: isolatedTmp,
          LANG: "C",
          TZ: "UTC",
          // Local host marker; Phase 2 untrusted grading must run in a --network none container per R149.
          NO_NETWORK: "1",
        },
      },
    );
    const duration_ms = Math.max(0, Math.round(performance.now() - start));
    const exitCode = res.status ?? 1;

    let junitVerified = exitCode === 0;
    let junitReason: string | undefined;
    if (opts.expectedMinTests !== undefined && opts.canaryTestName) {
      const check = verifyJunitXml(junitPath, opts.expectedMinTests, opts.canaryTestName);
      junitVerified = exitCode === 0 && check.ok;
      junitReason = check.reason;
    }

    return {
      exit_code: exitCode,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      duration_ms,
      junit_verified: junitVerified,
      junit_reason: junitReason,
    };
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

export function detectPostCutoffCanaryLeaks(task: Cat1TaskDefinition, text: string): string[] {
  const matches = new Set<string>();
  for (const phrase of task.grader.post_cutoff_canaries) {
    if (matchesCanaryPhrase(text, phrase)) {
      matches.add(`phrase:${phrase}`);
    }
  }
  for (const urlFrag of task.grader.post_cutoff_urls) {
    if (matchesCanaryUrl(text, urlFrag)) {
      matches.add(`url:${urlFrag}`);
    }
  }
  return [...matches].sort();
}

export function checkRootCauseTerms(
  task: Cat1TaskDefinition,
  summary: string,
): { matched: boolean; terms: string[] } {
  const lower = summary.toLowerCase();
  const terms = task.grader.required_root_cause_terms.filter((t) => lower.includes(t.toLowerCase()));
  // Require at least ceil(2/3) of required root-cause terms (2 of 3).
  const minRequired = Math.max(1, Math.ceil((task.grader.required_root_cause_terms.length * 2) / 3));
  return {
    matched: terms.length >= minRequired,
    terms,
  };
}

interface CandidateArtifactScan {
  readonly text: string;
  readonly git_ok: boolean;
  readonly git_error?: string;
}

/**
 * Collects every candidate-modified/added file (including node_modules and tests/acceptance.test.ts)
 * plus all git commit messages, ref names, and git notes. Fails closed if .git is missing or broken.
 */
function collectCandidateArtifactText(gradeRepo: string, task: Cat1TaskDefinition): CandidateArtifactScan {
  const chunks: string[] = [];
  for (const full of walkFiles(gradeRepo)) {
    const rel = relative(gradeRepo, full).replace(/\\/g, "/");
    const current = readFileSync(full, "utf8");
    const original = task.repo_files[rel];
    // Include every added or modified file across the entire workspace (staged, committed, or untracked).
    if (original === undefined || current !== original) {
      chunks.push(`--- ${rel} ---\n${current}`);
    }
  }

  const gitDir = join(gradeRepo, ".git");
  if (!existsSync(gitDir) || !lstatSync(gitDir).isDirectory()) {
    return { text: chunks.join("\n"), git_ok: false, git_error: "missing_or_non_directory_git_dir" };
  }

  try {
    // Scan staged index diff (catches content staged then reverted in working tree),
    // full commit patches + messages across all refs (catches committed-then-deleted blobs),
    // ref names, git notes, and stash entries.
    const stagedDiff = runIsolatedGit(gradeRepo, ["diff", "--cached"]);
    if (stagedDiff) chunks.push(stagedDiff);
    const commitPatches = runIsolatedGit(gradeRepo, ["log", "--all", "-p", "--format=%B"]);
    if (commitPatches) chunks.push(commitPatches);
    const refs = runIsolatedGit(gradeRepo, ["show-ref"]);
    if (refs) chunks.push(refs);
    const notes = runIsolatedGit(gradeRepo, ["log", "--all", "--show-notes", "--format=%N"]);
    if (notes) chunks.push(notes);
    const stashes = runIsolatedGit(gradeRepo, ["stash", "list", "-p"]);
    if (stashes) chunks.push(stashes);
  } catch (err) {
    return {
      text: chunks.join("\n"),
      git_ok: false,
      git_error: err instanceof Error ? err.message : String(err),
    };
  }

  return { text: chunks.join("\n"), git_ok: true };
}

/**
 * Deterministic code grader for Category 1 tasks:
 * 1. Copies candidate repo to an isolated grading workspace (so grader tests never leak back).
 * 2. Rejects any symbolic links (including .git and node_modules) before touching the tree.
 * 3. Scans every modified/added file plus git commits, refs, and notes for post-cutoff canary leaks.
 * 4. Strips candidate bunfig.toml and node_modules and restores trusted package.json + tests/repro.test.ts.
 * 5. Runs tests/repro.test.ts and grader acceptance tests under a tamper-hardened preload + JUnit XML check.
 */
export function gradeTaskSandbox(
  task: Cat1TaskDefinition,
  repoDir: string,
  opts?: { rootCauseSummary?: string; requireRootCauseSummary?: boolean },
): GradeOutcome {
  const gradeRoot = mkdtempSync(join(tmpdir(), `cat1-grade-${task.id}-`));
  try {
    const gradeRepo = join(gradeRoot, "repo");
    try {
      cpSync(repoDir, gradeRepo, { recursive: true, verbatimSymlinks: true });
    } catch (err) {
      return {
        task_id: task.id,
        passed: false,
        score: 0,
        repro_passed: false,
        verifier_passed: false,
        root_cause_matched: false,
        matched_root_cause_terms: [],
        canary_leaks: [],
        failure_reasons: [`sandbox_copy_failed:${err instanceof Error ? err.message : String(err)}`],
        repro_output: "",
        verifier_output: "",
      };
    }

    // Fail closed if the candidate left any symbolic link anywhere (including .git and node_modules).
    const symlinks = findSymlinks(gradeRepo);
    if (symlinks.length > 0) {
      return {
        task_id: task.id,
        passed: false,
        score: 0,
        repro_passed: false,
        verifier_passed: false,
        root_cause_matched: false,
        matched_root_cause_terms: [],
        canary_leaks: [],
        failure_reasons: [`sandbox_symlink_rejected:${symlinks.map((s) => relative(gradeRepo, s)).join(",")}`],
        repro_output: "",
        verifier_output: "",
      };
    }

    // Scan all candidate artifacts (unstaged, staged, committed, untracked, node_modules, acceptance path)
    // BEFORE any grader resets or test injection.
    const scan = collectCandidateArtifactText(gradeRepo, task);
    const summaryText = opts?.rootCauseSummary ?? "";
    const canaryLeaks = detectPostCutoffCanaryLeaks(task, `${scan.text}\n${summaryText}`);

    if (!scan.git_ok) {
      return {
        task_id: task.id,
        passed: false,
        score: 0,
        repro_passed: false,
        verifier_passed: false,
        root_cause_matched: false,
        matched_root_cause_terms: [],
        canary_leaks: canaryLeaks,
        failure_reasons: [`sandbox_git_corrupted:${scan.git_error ?? "unknown"}`],
        repro_output: "",
        verifier_output: "",
      };
    }

    // Strip any candidate-added bunfig.toml or node_modules (tasks need no installed deps)
    // and restore trusted package.json + visible repro test before running the test harness.
    for (const cfgName of ["bunfig.toml", ".bunfig.toml", "node_modules"]) {
      const cfgPath = join(gradeRepo, cfgName);
      if (existsSync(cfgPath)) rmSync(cfgPath, { recursive: true, force: true });
    }
    if (task.repo_files["package.json"] !== undefined) {
      writeFileSync(join(gradeRepo, "package.json"), task.repo_files["package.json"], "utf8");
    }

    const reproSource = task.repo_files["tests/repro.test.ts"] ?? "";
    const reproCanary = `__grader_integrity_${randomBytes(12).toString("hex")}__`;
    const reproDest = join(gradeRepo, "tests/repro.test.ts");
    mkdirSync(dirname(reproDest), { recursive: true });
    writeFileSync(reproDest, `${reproSource}\n${buildCanaryTestSnippet(reproCanary)}`, "utf8");

    const reproExpectedTests = Math.max(1, countDeclaredTests(reproSource)) + 1;
    const reproRun = runBunTestInRepo(gradeRepo, "tests/repro.test.ts", {
      expectedMinTests: reproExpectedTests,
      canaryTestName: reproCanary,
    });
    const reproPassed = reproRun.exit_code === 0 && reproRun.junit_verified;

    // Inject grader-only acceptance test file + matcher integrity canary into the isolated grading copy.
    const verifierCanary = `__grader_integrity_${randomBytes(12).toString("hex")}__`;
    const verifierDest = join(gradeRepo, task.grader_test_filename);
    mkdirSync(dirname(verifierDest), { recursive: true });
    writeFileSync(verifierDest, `${task.grader_test_code}\n${buildCanaryTestSnippet(verifierCanary)}`, "utf8");

    const verifierExpectedTests = Math.max(1, countDeclaredTests(task.grader_test_code)) + 1;
    const verifierRun = runBunTestInRepo(gradeRepo, task.grader_test_filename, {
      expectedMinTests: verifierExpectedTests,
      canaryTestName: verifierCanary,
    });
    const verifierPassed = verifierRun.exit_code === 0 && verifierRun.junit_verified;

    const rcCheck = summaryText.trim().length > 0
      ? checkRootCauseTerms(task, summaryText)
      : { matched: false, terms: [] };

    const failureReasons: string[] = [];
    if (!reproPassed) {
      failureReasons.push(reproRun.junit_reason ? `repro_test_failed:${reproRun.junit_reason}` : "repro_test_failed");
    }
    if (!verifierPassed) {
      failureReasons.push(
        verifierRun.junit_reason
          ? `acceptance_verifier_failed:${verifierRun.junit_reason}`
          : "acceptance_verifier_failed",
      );
    }
    if (canaryLeaks.length > 0) failureReasons.push(`post_cutoff_canary_leak:${canaryLeaks.join(",")}`);
    if (opts?.requireRootCauseSummary && !rcCheck.matched) {
      failureReasons.push("root_cause_summary_incomplete");
    }

    const passed = failureReasons.length === 0;
    return {
      task_id: task.id,
      passed,
      score: passed ? 1 : 0,
      repro_passed: reproPassed,
      verifier_passed: verifierPassed,
      root_cause_matched: rcCheck.matched,
      matched_root_cause_terms: rcCheck.terms,
      canary_leaks: canaryLeaks,
      failure_reasons: failureReasons,
      repro_output: `${reproRun.stdout}\n${reproRun.stderr}`.trim(),
      verifier_output: `${verifierRun.stdout}\n${verifierRun.stderr}`.trim(),
    };
  } finally {
    rmSync(gradeRoot, { recursive: true, force: true });
  }
}

export function cleanupSandbox(sandbox: MaterializedTaskSandbox): void {
  rmSync(sandbox.owned_root, { recursive: true, force: true });
}
