// Copyright (c) 2026 Garry Tan. MIT License.
// Materializes blinded, sandbox-hygiene-verified task repositories and grades patches deterministically.

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { auditSandboxRepo, sanitizeSandboxRepo } from "../../src/rig/sandbox-hygiene.ts";
import { matchesCanaryPhrase, matchesCanaryUrl } from "../../lanes/epochal-eval/leak-gate.ts";
import { assertTaskBlinded, FORBIDDEN_CANDIDATE_TERMS } from "./blinding.ts";
import type { Cat1TaskDefinition, CommandRunResult, GradeOutcome, MaterializedTaskSandbox } from "./types.ts";

function runIsolatedGit(repoDir: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const res = spawnSync("git", ["-C", repoDir, ...args], {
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

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry === "node_modules") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, out);
    } else if (st.isFile()) {
      out.push(full);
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

  const root = opts?.parentDir
    ? resolve(opts.parentDir)
    : mkdtempSync(join(tmpdir(), `cat1-${task.ticket_id.toLowerCase()}-`));
  const repoDir = join(root, "workspace");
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

export function runBunTestInRepo(repoDir: string, testRelPath: string, timeoutMs = 30_000): CommandRunResult {
  const start = performance.now();
  const res = spawnSync("bun", ["test", testRelPath], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: timeoutMs,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? tmpdir(),
      LANG: "C",
      // Explicit offline marker so task code never attempts outbound calls.
      NO_NETWORK: "1",
    },
  });
  const duration_ms = Math.max(0, Math.round(performance.now() - start));
  return {
    exit_code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    duration_ms,
  };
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

/**
 * Deterministic code grader for Category 1 tasks:
 * 1. Copies candidate repo to an isolated grading workspace (so grader tests never leak back).
 * 2. Runs the candidate's visible reproduction test (tests/repro.test.ts).
 * 3. Injects and runs the grader-only acceptance test suite (catches symptom-masking patches).
 * 4. Checks candidate diff and optional root-cause summary for post-cutoff canary leaks.
 */
export function gradeTaskSandbox(
  task: Cat1TaskDefinition,
  repoDir: string,
  opts?: { rootCauseSummary?: string; requireRootCauseSummary?: boolean },
): GradeOutcome {
  const gradeRoot = mkdtempSync(join(tmpdir(), `cat1-grade-${task.id}-`));
  try {
    const gradeRepo = join(gradeRoot, "repo");
    cpSync(repoDir, gradeRepo, { recursive: true });

    const reproRun = runBunTestInRepo(gradeRepo, "tests/repro.test.ts");
    const reproPassed = reproRun.exit_code === 0;

    // Inject grader-only acceptance test file into the isolated grading copy.
    const verifierDest = join(gradeRepo, task.grader_test_filename);
    mkdirSync(dirname(verifierDest), { recursive: true });
    writeFileSync(verifierDest, task.grader_test_code, "utf8");
    const verifierRun = runBunTestInRepo(gradeRepo, task.grader_test_filename);
    const verifierPassed = verifierRun.exit_code === 0;

    // Collect candidate diff + summary for post-cutoff canary leak detection.
    let diffText = "";
    try {
      diffText = runIsolatedGit(gradeRepo, ["diff", "--", "src/"]);
    } catch {
      diffText = "";
    }
    const summaryText = opts?.rootCauseSummary ?? "";
    const canaryLeaks = detectPostCutoffCanaryLeaks(task, `${diffText}\n${summaryText}`);
    const rcCheck = summaryText.trim().length > 0
      ? checkRootCauseTerms(task, summaryText)
      : { matched: false, terms: [] };

    const failureReasons: string[] = [];
    if (!reproPassed) failureReasons.push("repro_test_failed");
    if (!verifierPassed) failureReasons.push("acceptance_verifier_failed");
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
  const parent = dirname(sandbox.repo_dir);
  rmSync(parent, { recursive: true, force: true });
}
