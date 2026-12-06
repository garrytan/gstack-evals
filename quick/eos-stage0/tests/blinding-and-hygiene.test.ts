// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditCandidateBlinding, findBlindingTerms, FORBIDDEN_CANDIDATE_TERMS } from "../blinding.ts";
import { materializeTaskRepo } from "../materialize.ts";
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
      writeFileSync(join(mat.repoDir, "README.md"), "Internal eos stage0 benchmark note\n", "utf8");
      const res = auditCandidateBlinding({
        repoDir: mat.repoDir,
        prompt: "Complete the gstack-evals grader prompt",
      });
      expect(res.ok).toBe(false);
      const terms = new Set(res.violations.map((v) => v.term));
      expect(terms.has("eos")).toBe(true);
      expect(terms.has("stage0")).toBe(true);
      expect(terms.has("benchmark")).toBe(true);
      expect(terms.has("gstack-evals")).toBe(true);
      expect(terms.has("grader")).toBe(true);
    } finally {
      mat.cleanup();
    }
  });
});
