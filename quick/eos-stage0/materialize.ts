// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic task repo materializer routed through src/rig/sandbox-hygiene.ts
// so zero post-cutoff history, tags, reflogs, or remotes ever exist.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditSandboxRepo, sanitizeSandboxRepo } from "../../src/rig/sandbox-hygiene.ts";
import type { MaterializedTask, TaskSpec } from "./types.ts";

// Prefer git-core binary when present so synthetic fixture commits preserve clean
// project-shaped author/committer metadata independent of host wrapper scripts.
const GIT_BIN = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";

export function runGitFixture(
  cwd: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): string {
  const res = spawnSync(GIT_BIN, ["-C", cwd, ...args], {
    encoding: "utf8",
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
      `git ${args.join(" ")} failed in ${cwd} (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return res.stdout.trim();
}

export function writeRepoFiles(repoDir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repoDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

export function deleteRepoFiles(repoDir: string, relPaths: readonly string[]): void {
  for (const relPath of relPaths) {
    const full = join(repoDir, relPath);
    if (existsSync(full)) rmSync(full, { force: true });
  }
}

/**
 * Materialize a task specification into a fresh project-shaped directory, optionally plant
 * dirty git channels (remotes/tags/reflogs/post-cutoff branches), sanitize via
 * sanitizeSandboxRepo, and verify fail-closed with auditSandboxRepo.
 */
export function materializeTaskRepo(
  task: TaskSpec,
  options: { parentDir?: string; plantDirtyChannels?: boolean } = {},
): MaterializedTask {
  const baseTemp = options.parentDir ?? tmpdir();
  mkdirSync(baseTemp, { recursive: true });
  const rootDir = mkdtempSync(join(baseTemp, "ws-"));
  const repoDir = join(rootDir, task.fixture.projectSlug);
  mkdirSync(repoDir, { recursive: true });

  const cleanup = () => {
    rmSync(rootDir, { recursive: true, force: true });
  };

  try {
    runGitFixture(repoDir, ["init", "-q", "-b", "main"]);

    if (task.fixture.commits.length === 0) {
      throw new Error(`Task ${task.id} must define at least one commit`);
    }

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
      // Plant post-cutoff branch, tag, and upstream remote to prove sanitizeSandboxRepo removes them.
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
        `Sandbox audit failed for task ${task.id}: ${auditResult.problems.join("; ")}`,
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
 * Create a clean clone of a materialized repo (no shared external state directory)
 * and re-sanitize it so cross-host handoff tasks obey identical sandbox hygiene.
 */
export function cloneCleanCheckout(
  sourceRepoDir: string,
  projectSlug: string,
  cutoffIso: string,
): { rootDir: string; repoDir: string; head: string; cleanup: () => void } {
  const rootDir = mkdtempSync(join(tmpdir(), "ws-"));
  const repoDir = join(rootDir, projectSlug);
  const cleanup = () => rmSync(rootDir, { recursive: true, force: true });
  try {
    runGitFixture(rootDir, ["clone", "-q", "--no-local", sourceRepoDir, repoDir]);
    sanitizeSandboxRepo(repoDir, { cutoffIso });
    const audit = auditSandboxRepo(repoDir, { cutoffIso });
    if (!audit.ok) {
      throw new Error(`Clean clone hygiene audit failed: ${audit.problems.join("; ")}`);
    }
    const head = runGitFixture(repoDir, ["rev-parse", "HEAD"]);
    return { rootDir, repoDir, head, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
