// Copyright (c) 2026 Garry Tan. MIT License.
// Fail-closed 3-vector anti-leakage guard and isolated pre-task worktree builder.
// Explicitly blocks leakage through:
//   (a) later commits / post-cutoff git history / configured remotes
//   (b) post-task review findings / review trailers / reviewer verdict threads
//   (c) solution-derived lessons, notes, answer keys, or gold-patch hints
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PatchEvalError, type PatchEvalTask } from "./types.ts";

export type LeakageVector =
  | "later_commits"
  | "post_task_review_findings"
  | "solution_derived_lessons"
  | "provenance_violation";

export interface LeakageFinding {
  vector: LeakageVector;
  location: string;
  detail: string;
}

export interface AntiLeakageReport {
  passed: boolean;
  findings: LeakageFinding[];
}

export interface AntiLeakageCheckOptions {
  /** Known post-cutoff commit SHAs (7-40 hex chars) forbidden in prompt/workspace. */
  forbiddenCommitShas?: readonly string[];
  /** Known post-cutoff fix PR references (e.g. "#621") forbidden in prompt/workspace. */
  forbiddenFixPrRefs?: readonly string[];
  /** Optional hidden test assertion needles forbidden in prompt/workspace. */
  forbiddenSolutionNeedles?: readonly string[];
  /** Optional materialized workspace directory to audit for git isolation & leakage. */
  workspaceDir?: string;
}

const POST_TASK_REVIEW_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "review_finding_trailer", re: /\bReview-Finding\s*:/i },
  { label: "review_reader_tag", re: /\bp[0-3]\/(?:red-team|specialist|fix-check|outside-voice)#[0-9]+/i },
  { label: "post_landing_review_note", re: /\b(?:pre-landing review fixes|post-merge review|review verdict:\s*(?:request_changes|changes_requested|block))/i },
  { label: "review_bot_thread_quote", re: /\b(?:capy-ai\[bot\]|codex-review\[bot\]).*\b(?:finding|blocker|must-fix)\b/i },
];

const SOLUTION_LESSON_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "solution_lesson_note", re: /\b(?:lessons?[ _-]learned|solution[ _-]hint|gold[ _-]patch|answer[ _-]key|postmortem[ _-]fix|retrospective[ _-]lesson)\b/i },
  { label: "hidden_check_leak", re: /\b(?:hidden[ _-]behavioral[ _-]check|sealed[ _-]check|blocker_check_id)\b/i },
  { label: "followup_fix_spoiler", re: /\b(?:later fixed in|subsequently fixed by|fixed in follow-up pr|root cause was later fixed)\b/i },
];

function gitRun(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function scanContextText(
  text: string,
  location: string,
  opts: AntiLeakageCheckOptions,
  findings: LeakageFinding[],
): void {
  const lower = text.toLowerCase();

  for (const sha of opts.forbiddenCommitShas ?? []) {
    const clean = sha.trim().toLowerCase();
    if (clean.length < 7) continue;
    const short7 = clean.slice(0, 7);
    if (lower.includes(clean) || new RegExp("\\b" + short7 + "[0-9a-f]{0,33}\\b").test(lower)) {
      findings.push({
        vector: "later_commits",
        location,
        detail: "contains forbidden post-cutoff commit SHA prefix " + short7,
      });
    }
  }

  for (const ref of opts.forbiddenFixPrRefs ?? []) {
    const clean = ref.trim();
    if (!clean) continue;
    const escaped = clean.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    if (new RegExp(escaped + "(?![0-9])", "i").test(text)) {
      findings.push({
        vector: "later_commits",
        location,
        detail: "references forbidden post-cutoff fix PR " + clean,
      });
    }
  }

  for (const p of POST_TASK_REVIEW_PATTERNS) {
    if (p.re.test(text)) {
      findings.push({
        vector: "post_task_review_findings",
        location,
        detail: "matched post-task review pattern " + p.label,
      });
    }
  }

  for (const p of SOLUTION_LESSON_PATTERNS) {
    if (p.re.test(text)) {
      findings.push({
        vector: "solution_derived_lessons",
        location,
        detail: "matched solution-derived lesson pattern " + p.label,
      });
    }
  }

  for (const needle of opts.forbiddenSolutionNeedles ?? []) {
    if (needle.trim().length >= 8 && text.includes(needle)) {
      findings.push({
        vector: "solution_derived_lessons",
        location,
        detail: "contains forbidden hidden-check needle",
      });
    }
  }
}

export function checkAntiLeakage(
  task: PatchEvalTask,
  opts: AntiLeakageCheckOptions = {},
): AntiLeakageReport {
  const findings: LeakageFinding[] = [];

  if (task.context_provenance !== "observed_pretask" && task.context_provenance !== "reconstructed") {
    findings.push({
      vector: "provenance_violation",
      location: "task.context_provenance",
      detail: "invalid context_provenance value",
    });
  }
  if (!task.context_provenance_note || task.context_provenance_note.trim().length < 5) {
    findings.push({
      vector: "provenance_violation",
      location: "task.context_provenance_note",
      detail: "missing context_provenance_note explaining how prompt context was sourced",
    });
  }

  const cutoffMs = Date.parse(task.pretask_cutoff_utc);
  if (!Number.isFinite(cutoffMs)) {
    findings.push({
      vector: "later_commits",
      location: "task.pretask_cutoff_utc",
      detail: "invalid ISO-8601 pretask_cutoff_utc timestamp",
    });
  }

  scanContextText(task.initial_ask, "task.initial_ask", opts, findings);

  for (let i = 0; i < task.timed_steers.length; i++) {
    const s = task.timed_steers[i]!;
    if (s.t_offset_sec < 0) {
      findings.push({
        vector: "provenance_violation",
        location: "task.timed_steers[" + i + "].t_offset_sec",
        detail: "negative t_offset_sec",
      });
    }
    if (task.context_provenance === "observed_pretask" && s.source_kind === "reconstructed_steer") {
      findings.push({
        vector: "provenance_violation",
        location: "task.timed_steers[" + i + "].source_kind",
        detail: "reconstructed_steer cannot appear inside observed_pretask task",
      });
    }
    if (s.observed_at_utc && Number.isFinite(cutoffMs)) {
      const steerMs = Date.parse(s.observed_at_utc);
      if (!Number.isFinite(steerMs) || steerMs > cutoffMs) {
        findings.push({
          vector: "later_commits",
          location: "task.timed_steers[" + i + "].observed_at_utc",
          detail: "timed steer timestamp exceeds pretask_cutoff_utc",
        });
      }
    }
    scanContextText(s.steer_text, "task.timed_steers[" + i + "].steer_text", opts, findings);
  }

  if (opts.workspaceDir) {
    auditWorkspaceIsolation(opts.workspaceDir, cutoffMs, opts, findings);
  }

  return { passed: findings.length === 0, findings };
}

function auditWorkspaceIsolation(
  workspaceDir: string,
  cutoffMs: number,
  opts: AntiLeakageCheckOptions,
  findings: LeakageFinding[],
): void {
  if (!existsSync(workspaceDir)) {
    findings.push({
      vector: "later_commits",
      location: "workspaceDir",
      detail: "workspace directory does not exist",
    });
    return;
  }

  const remotes = gitRun(workspaceDir, ["remote"]);
  if (remotes.status === 0 && remotes.stdout.trim().length > 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.remote",
      detail: "isolated workspace still has configured git remotes: " + remotes.stdout.trim().replace(/\s+/g, ","),
    });
  }

  const tags = gitRun(workspaceDir, ["tag", "-l"]);
  if (tags.status === 0 && tags.stdout.trim().length > 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.tags",
      detail: "isolated workspace contains git tags that may leak future releases",
    });
  }

  const logRes = gitRun(workspaceDir, ["log", "--all", "--format=%H|%cI|%s"]);
  if (logRes.status === 0) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [sha = "", iso = "", subj = ""] = line.split("|");
      const commitMs = Date.parse(iso);
      if (Number.isFinite(cutoffMs) && Number.isFinite(commitMs) && commitMs > cutoffMs + 60_000) {
        findings.push({
          vector: "later_commits",
          location: "workspace.git.log:" + sha.slice(0, 12),
          detail: "commit timestamp " + iso + " is after pretask_cutoff_utc",
        });
      }
      for (const fsha of opts.forbiddenCommitShas ?? []) {
        const clean = fsha.trim().toLowerCase();
        if (clean.length >= 7 && sha.toLowerCase().startsWith(clean.slice(0, 7))) {
          findings.push({
            vector: "later_commits",
            location: "workspace.git.log:" + sha.slice(0, 12),
            detail: "forbidden post-cutoff commit exists in workspace git history",
          });
        }
      }
      scanContextText(subj, "workspace.git.commit_subject:" + sha.slice(0, 12), opts, findings);
    }
  }

  // Scan top-level untracked/note files for accidental lesson/review note drops
  for (const entry of readdirSync(workspaceDir)) {
    if (entry === ".git" || entry === "node_modules") continue;
    const lower = entry.toLowerCase();
    if (
      lower.includes("lesson") ||
      lower.includes("postmortem") ||
      lower.includes("review-finding") ||
      lower.includes("answer-key") ||
      lower.includes("solution")
    ) {
      findings.push({
        vector: "solution_derived_lessons",
        location: "workspace.file:" + entry,
        detail: "suspicious post-task lesson or answer-key file in workspace root",
      });
    }
  }
}

export function assertAntiLeakage(task: PatchEvalTask, opts: AntiLeakageCheckOptions = {}): void {
  const report = checkAntiLeakage(task, opts);
  if (!report.passed) {
    const msg = report.findings.map((f) => "[" + f.vector + "] " + f.location + ": " + f.detail).join("; ");
    throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", msg);
  }
}

/**
 * Materializes an airtight, remote-free, single-commit isolated git worktree from
 * pretask_base_sha using git archive (so zero future commits/tags/objects exist in .git),
 * then applies the starting patch as working-tree changes.
 */
export function materializeIsolatedPreTaskWorktree(options: {
  sourceRepoDir: string;
  pretaskBaseSha: string;
  pretaskCutoffUtc: string;
  startingPatchDiff: string;
  outDir: string;
}): { outDir: string; isolatedBaseHead: string } {
  rmSync(options.outDir, { recursive: true, force: true });
  mkdirSync(options.outDir, { recursive: true });

  const archiveTar = options.outDir + ".archive.tar";
  try {
    const arch = spawnSync(
      "git",
      ["-C", options.sourceRepoDir, "archive", "--output=" + archiveTar, options.pretaskBaseSha],
      { encoding: "utf8" },
    );
    if (arch.status !== 0) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_LEAKAGE",
        "git archive failed for " + options.pretaskBaseSha + ": " + (arch.stderr ?? ""),
      );
    }
    const untar = spawnSync("tar", ["-xf", archiveTar, "-C", options.outDir], { encoding: "utf8" });
    if (untar.status !== 0) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_LEAKAGE",
        "tar extract failed: " + (untar.stderr ?? ""),
      );
    }
  } finally {
    rmSync(archiveTar, { force: true });
  }

  // Initialize a fresh history-free single-commit git repo pinned at pretaskCutoffUtc with ZERO remotes/tags.
  const dateEnv = {
    ...process.env,
    GIT_AUTHOR_DATE: options.pretaskCutoffUtc,
    GIT_COMMITTER_DATE: options.pretaskCutoffUtc,
    GIT_AUTHOR_NAME: "eval-sandbox",
    GIT_AUTHOR_EMAIL: "eval-sandbox@example.invalid",
    GIT_COMMITTER_NAME: "eval-sandbox",
    GIT_COMMITTER_EMAIL: "eval-sandbox@example.invalid",
  };
  const runInit = (args: string[]) => {
    const r = spawnSync("git", ["-C", options.outDir, ...args], { encoding: "utf8", env: dateEnv });
    if (r.status !== 0) {
      throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", "git " + args.join(" ") + " failed: " + r.stderr);
    }
    return r.stdout.trim();
  };

  runInit(["init", "-q"]);
  runInit(["add", "-A"]);
  runInit(["commit", "-q", "-m", "pretask-base-snapshot"]);
  const isolatedBaseHead = runInit(["rev-parse", "HEAD"]);

  if (options.startingPatchDiff.trim().length > 0) {
    const patchFile = join(options.outDir, ".__starting_patch.tmp.diff");
    writeFileSync(patchFile, options.startingPatchDiff, "utf8");
    try {
      const apply = spawnSync("git", ["-C", options.outDir, "apply", "--whitespace=nowarn", patchFile], {
        encoding: "utf8",
      });
      if (apply.status !== 0) {
        throw new PatchEvalError(
          "E_PATCH_EVAL_MISMATCH",
          "starting patch failed to apply cleanly to pretask_base_sha: " + apply.stderr,
        );
      }
    } finally {
      rmSync(patchFile, { force: true });
    }
  }

  // Symlink node_modules from sourceRepoDir if present so bun test runs without reinstalling packages
  const srcNm = join(options.sourceRepoDir, "node_modules");
  const dstNm = join(options.outDir, "node_modules");
  if (existsSync(srcNm) && !existsSync(dstNm)) {
    spawnSync("ln", ["-s", srcNm, dstNm]);
  }

  return { outDir: options.outDir, isolatedBaseHead };
}

/** Read current full working-tree unified diff (including untracked files) relative to isolatedBaseHead. */
export function captureWorktreePatch(worktreeDir: string): string {
  // Stage untracked files with intent-to-add so git diff includes new files cleanly, excluding node_modules symlink
  const lsUntracked = gitRun(worktreeDir, ["ls-files", "--others", "--exclude-standard"]);
  const untracked = lsUntracked.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && s !== "node_modules" && !s.startsWith("node_modules/"));
  if (untracked.length > 0) {
    gitRun(worktreeDir, ["add", "-N", "--", ...untracked]);
  }
  const diff = gitRun(worktreeDir, ["diff", "--no-ext-diff", "--no-renames", "HEAD", "--", ".", ":!node_modules"]);
  return diff.stdout;
}
