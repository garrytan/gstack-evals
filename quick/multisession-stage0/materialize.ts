// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic task repo materializer routed through src/rig/sandbox-hygiene.ts
// with strict path-containment validation before any filesystem mutation.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { auditSandboxRepo, sanitizeSandboxRepo } from "../../src/rig/sandbox-hygiene.ts";
import type { MaterializedTask, TaskSpec } from "./types.ts";

const GIT_BIN = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function assertSafeProjectSlug(slug: string): string {
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new Error("Unsafe fixture projectSlug (expected lowercase kebab-case slug): " + JSON.stringify(slug));
  }
  return slug;
}

/** Resolve relPath strictly inside repoDir; throws on absolute paths, '..', or .git traversal. */
export function resolveWithinRepo(repoDir: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\\")) {
    throw new Error("Fixture path must be a relative POSIX path: " + JSON.stringify(relPath));
  }
  const root = resolve(repoDir);
  const full = resolve(root, relPath);
  const rel = relative(root, full);
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("Fixture path escapes repository root: " + JSON.stringify(relPath));
  }
  const firstSeg = rel.split("/")[0];
  if (firstSeg === ".git") {
    throw new Error("Fixture path must not target .git metadata: " + JSON.stringify(relPath));
  }
  return full;
}

export function runGitFixture(
  cwd: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): string {
  const res = spawnSync(GIT_BIN, ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      XDG_CONFIG_HOME: "/nonexistent",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Alex Rivera",
      GIT_AUTHOR_EMAIL: "alex@acme-eng.invalid",
      GIT_COMMITTER_NAME: "Alex Rivera",
      GIT_COMMITTER_EMAIL: "alex@acme-eng.invalid",
      ...extraEnv,
    },
  });
  if (res.status !== 0) {
    throw new Error(
      "git " + args.join(" ") + " failed in " + cwd + " (exit " + String(res.status) + "): " + (res.stderr || res.stdout).trim(),
    );
  }
  return res.stdout.trim();
}

export function writeRepoFiles(repoDir: string, files: Readonly<Record<string, string>>): void {
  // Validate every target path before mutating any file.
  const resolved: Array<{ full: string; content: string }> = [];
  for (const [relPath, content] of Object.entries(files)) {
    resolved.push({ full: resolveWithinRepo(repoDir, relPath), content });
  }
  for (const item of resolved) {
    mkdirSync(dirname(item.full), { recursive: true });
    writeFileSync(item.full, item.content, "utf8");
  }
}

export function deleteRepoFiles(repoDir: string, relPaths: readonly string[]): void {
  const resolved = relPaths.map((relPath) => resolveWithinRepo(repoDir, relPath));
  for (const full of resolved) {
    if (existsSync(full)) rmSync(full, { force: true });
  }
}

export function materializeTaskRepo(
  task: TaskSpec,
  options: { parentDir?: string; plantDirtyChannels?: boolean } = {},
): MaterializedTask {
  const safeSlug = assertSafeProjectSlug(task.fixture.projectSlug);
  const baseTemp = options.parentDir ?? tmpdir();
  mkdirSync(baseTemp, { recursive: true });
  const rootDir = mkdtempSync(join(baseTemp, "ws-"));
  const repoDir = join(rootDir, safeSlug);
  mkdirSync(repoDir, { recursive: true });

  const cleanup = () => {
    rmSync(rootDir, { recursive: true, force: true });
  };

  try {
    if (task.fixture.commits.length === 0) {
      throw new Error("Task " + task.id + " must define at least one commit");
    }

    // Pre-validate every file write and deletion across all commits before touching disk.
    for (const commit of task.fixture.commits) {
      for (const relPath of Object.keys(commit.files)) resolveWithinRepo(repoDir, relPath);
      for (const relPath of commit.deleteFiles ?? []) resolveWithinRepo(repoDir, relPath);
    }

    runGitFixture(repoDir, ["init", "-q", "-b", "main"]);

    for (const commit of task.fixture.commits) {
      writeRepoFiles(repoDir, commit.files);
      if (commit.deleteFiles?.length) {
        deleteRepoFiles(repoDir, commit.deleteFiles);
      }
      runGitFixture(repoDir, ["add", "-A"]);
      const env: Record<string, string> = {
        GIT_AUTHOR_DATE: commit.timestampIso,
        GIT_COMMITTER_DATE: commit.timestampIso,
      };
      if (commit.authorName) {
        env.GIT_AUTHOR_NAME = commit.authorName;
        env.GIT_COMMITTER_NAME = commit.authorName;
      }
      if (commit.authorEmail) {
        env.GIT_AUTHOR_EMAIL = commit.authorEmail;
        env.GIT_COMMITTER_EMAIL = commit.authorEmail;
      }
      runGitFixture(repoDir, ["commit", "-q", "-m", commit.message], env);
    }

    const shouldPlantDirty = options.plantDirtyChannels ?? task.fixture.plantDirtyChannels ?? false;
    if (shouldPlantDirty) {
      runGitFixture(repoDir, ["remote", "add", "origin", "https://example.invalid/org/repo.git"]);
      runGitFixture(repoDir, ["tag", "v0.9.0-pre"]);
      runGitFixture(repoDir, ["checkout", "-q", "-b", "future-work"]);
      writeRepoFiles(repoDir, { "NOTES_FUTURE.md": "Post-cutoff internal scratch note\n" });
      runGitFixture(repoDir, ["add", "-A"]);
      runGitFixture(repoDir, ["commit", "-q", "-m", "post-cutoff scratch"], {
        GIT_AUTHOR_DATE: "2026-11-15T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-15T00:00:00Z",
      });
      runGitFixture(repoDir, ["checkout", "-q", "main"]);
    }

    const sanitizeResult = sanitizeSandboxRepo(repoDir, {
      cutoffIso: task.fixture.cutoffIso,
    });
    const auditResult = auditSandboxRepo(repoDir, {
      cutoffIso: task.fixture.cutoffIso,
    });
    if (!auditResult.ok) {
      throw new Error(
        "Sandbox audit failed for task " + task.id + ": " + auditResult.problems.join("; "),
      );
    }

    const baseHead = runGitFixture(repoDir, ["rev-parse", "HEAD"]);
    return {
      task,
      rootDir,
      repoDir,
      baseHead,
      sanitizeResult,
      auditResult,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Create a clean sanitized input clone (no shared external state) obeying pre-cutoff hygiene.
 */
export function cloneCleanCheckout(
  sourceRepoDir: string,
  projectSlug: string,
  cutoffIso: string,
): { rootDir: string; repoDir: string; head: string; cleanup: () => void } {
  const safeSlug = assertSafeProjectSlug(projectSlug);
  const rootDir = mkdtempSync(join(tmpdir(), "ws-"));
  const repoDir = join(rootDir, safeSlug);
  const cleanup = () => rmSync(rootDir, { recursive: true, force: true });
  try {
    runGitFixture(rootDir, ["clone", "-q", "--no-local", sourceRepoDir, repoDir]);
    sanitizeSandboxRepo(repoDir, { cutoffIso });
    const audit = auditSandboxRepo(repoDir, { cutoffIso });
    if (!audit.ok) {
      throw new Error("Clean clone hygiene audit failed: " + audit.problems.join("; "));
    }
    const head = runGitFixture(repoDir, ["rev-parse", "HEAD"]);
    return { rootDir, repoDir, head, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Clone a completed candidate repository for post-submission grading (preserving legitimate
 * candidate commits whose timestamps are after the pre-trial cutoffIso).
 */
export function cloneSubmissionForGrading(
  sourceRepoDir: string,
  projectSlug: string,
): { rootDir: string; repoDir: string; head: string; cleanup: () => void } {
  const safeSlug = assertSafeProjectSlug(projectSlug);
  const rootDir = mkdtempSync(join(tmpdir(), "grd-"));
  const repoDir = join(rootDir, safeSlug);
  const cleanup = () => rmSync(rootDir, { recursive: true, force: true });
  try {
    runGitFixture(rootDir, ["clone", "-q", "--no-local", sourceRepoDir, repoDir]);
    const head = runGitFixture(repoDir, ["rev-parse", "HEAD"]);
    return { rootDir, repoDir, head, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
