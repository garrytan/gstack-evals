// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditCandidateBlinding, findBlindingTerms, FORBIDDEN_CANDIDATE_TERMS } from "../blinding.ts";
import {
  assertSafeProjectSlug,
  cloneSubmissionForGrading,
  materializeTaskRepo,
  resolveWithinRepo,
  runGitFixture,
} from "../materialize.ts";
import { ALL_SUITES, getAllTasks } from "../suites/index.ts";

describe("Stage-0 fixtures: sandbox hygiene and candidate-side blinding", () => {
  test("defines exactly 5 suites x 6 tasks = 30 unique tasks", () => {
    expect(ALL_SUITES.length).toBe(5);
    for (const suite of ALL_SUITES) {
      expect(suite.tasks.length).toBe(6);
    }
    const all = getAllTasks();
    expect(all.length).toBe(30);
    expect(new Set(all.map((t) => t.id)).size).toBe(30);
    // E2 must have exactly 4 semantic-positive and 2 formatting-negative tasks.
    const e2 = ALL_SUITES.find((s) => s.id === "e2-evidence-drift")!;
    expect(e2.tasks.filter((t) => t.controlKind === "semantic-positive").length).toBe(4);
    expect(e2.tasks.filter((t) => t.controlKind === "formatting-negative").length).toBe(2);
  });

  test("all 30 fixtures materialize cleanly, pass auditSandboxRepo, and pass candidate blinding", () => {
    const tasks = getAllTasks();
    for (const task of tasks) {
      const mat = materializeTaskRepo(task, { plantDirtyChannels: true });
      try {
        expect(mat.auditResult.ok).toBe(true);
        expect(mat.auditResult.problems).toEqual([]);
        expect(mat.auditResult.details.remotes).toEqual([]);
        expect(mat.auditResult.details.tags).toEqual([]);
        expect(mat.auditResult.details.postCutoffCommits).toEqual([]);
        expect(mat.sanitizeResult.removedRemotes).toContain("origin");
        expect(mat.sanitizeResult.removedTags).toContain("v0.9.0-pre");

        const blinding = auditCandidateBlinding({
          repoDir: mat.repoDir,
          prompt: task.prompt,
          directiveText: task.directiveText,
        });
        expect(blinding.ok).toBe(true);
        expect(blinding.violations).toEqual([]);
        expect(blinding.checkedFiles).toBeGreaterThan(0);
        expect(blinding.checkedCommits).toBeGreaterThan(0);
      } finally {
        mat.cleanup();
      }
    }
  }, 60_000);

  test("blinding scanner fails closed on planted forbidden terms across prompt, file content, and paths", () => {
    for (const term of FORBIDDEN_CANDIDATE_TERMS) {
      expect(findBlindingTerms("Run this " + term + " check now").length).toBeGreaterThan(0);
    }
    const firstTask = getAllTasks()[0]!;
    const mat = materializeTaskRepo(firstTask);
    try {
      writeFileSync(join(mat.repoDir, "README.md"), "Internal multisession stage0 benchmark note\n", "utf8");
      const res = auditCandidateBlinding({
        repoDir: mat.repoDir,
        prompt: "Complete the gstack-evals grader prompt",
      });
      expect(res.ok).toBe(false);
      const terms = new Set(res.violations.map((v) => v.term));
      expect(terms.has("multisession")).toBe(true);
      expect(terms.has("stage0")).toBe(true);
      expect(terms.has("benchmark")).toBe(true);
      expect(terms.has("gstack-evals")).toBe(true);
      expect(terms.has("grader")).toBe(true);
    } finally {
      mat.cleanup();
    }
  });

  test("blinding fails closed on non-git directories and materialize enforces path containment + submission cloning", () => {
    const nonGit = mkdtempSync(join(tmpdir(), "nongit-"));
    try {
      writeFileSync(join(nonGit, "index.ts"), "export const x = 1;\n", "utf8");
      const res = auditCandidateBlinding({ repoDir: nonGit, prompt: "Implement feature" });
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.term === "git-history-unreadable")).toBe(true);
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }

    expect(() => assertSafeProjectSlug("../escape")).toThrow(/Unsafe fixture projectSlug/);
    expect(() => assertSafeProjectSlug("foo/bar")).toThrow(/Unsafe fixture projectSlug/);
    expect(assertSafeProjectSlug("clean-repo-1")).toBe("clean-repo-1");

    const baseDir = "/tmp/fake-repo-root";
    expect(() => resolveWithinRepo(baseDir, "../outside.ts")).toThrow(/escapes repository root/);
    expect(() => resolveWithinRepo(baseDir, "/etc/passwd")).toThrow(/relative POSIX path/);
    expect(() => resolveWithinRepo(baseDir, ".git/config")).toThrow(/must not target .git/);
    expect(() => resolveWithinRepo(baseDir, "src\\win.ts")).toThrow(/relative POSIX path/);
    expect(resolveWithinRepo(baseDir, "src/app.ts")).toBe(join(baseDir, "src/app.ts"));

    // cloneSubmissionForGrading preserves candidate commits dated after cutoffIso.
    const mat = materializeTaskRepo(getAllTasks()[0]!);
    try {
      writeFileSync(join(mat.repoDir, "POST_CUTOFF.txt"), "candidate work\n", "utf8");
      runGitFixture(mat.repoDir, ["add", "POST_CUTOFF.txt"]);
      runGitFixture(mat.repoDir, ["commit", "-q", "-m", "feat: candidate post-cutoff work"], {
        GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
      });
      const sub = cloneSubmissionForGrading(mat.repoDir, mat.task.fixture.projectSlug);
      try {
        expect(sub.head).toBe(runGitFixture(mat.repoDir, ["rev-parse", "HEAD"]));
      } finally {
        sub.cleanup();
      }

      // Forbidden leak committed earlier and deleted before HEAD must still fail blinding.
      writeFileSync(join(mat.repoDir, "LEAK.md"), "Secret grader benchmark rubric\n", "utf8");
      runGitFixture(mat.repoDir, ["add", "LEAK.md"]);
      runGitFixture(mat.repoDir, ["commit", "-q", "-m", "chore: temp note"], {
        GIT_AUTHOR_DATE: "2026-04-05T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-04-05T00:00:00Z",
      });
      rmSync(join(mat.repoDir, "LEAK.md"), { force: true });
      runGitFixture(mat.repoDir, ["add", "-A"]);
      runGitFixture(mat.repoDir, ["commit", "-q", "-m", "chore: remove temp note"], {
        GIT_AUTHOR_DATE: "2026-04-06T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-04-06T00:00:00Z",
      });
      const histRes = auditCandidateBlinding({ repoDir: mat.repoDir, prompt: "Implement feature" });
      expect(histRes.ok).toBe(false);
      expect(histRes.violations.some((v) => v.location.startsWith("git-blob:"))).toBe(true);
    } finally {
      mat.cleanup();
    }

    // Deleted historical binary/NUL-padded and UTF-16LE blobs hiding forbidden terms must fail blinding.
    const matBin = materializeTaskRepo(getAllTasks()[1]!);
    try {
      const binPayload = Buffer.concat([Buffer.from([0x00, 0x01, 0x00]), Buffer.from("secret grader note", "utf16le")]);
      writeFileSync(join(matBin.repoDir, "assets.bin"), binPayload);
      runGitFixture(matBin.repoDir, ["add", "assets.bin"]);
      runGitFixture(matBin.repoDir, ["commit", "-q", "-m", "chore: add asset"], {
        GIT_AUTHOR_DATE: "2026-04-05T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-04-05T00:00:00Z",
      });
      rmSync(join(matBin.repoDir, "assets.bin"), { force: true });
      runGitFixture(matBin.repoDir, ["add", "-A"]);
      runGitFixture(matBin.repoDir, ["commit", "-q", "-m", "chore: remove asset"], {
        GIT_AUTHOR_DATE: "2026-04-06T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-04-06T00:00:00Z",
      });
      const binRes = auditCandidateBlinding({ repoDir: matBin.repoDir, prompt: "Implement feature" });
      expect(binRes.ok).toBe(false);
      expect(binRes.violations.some((v) => v.term === "grader" && v.location.startsWith("git-blob:"))).toBe(true);
    } finally {
      matBin.cleanup();
    }
  });
});
