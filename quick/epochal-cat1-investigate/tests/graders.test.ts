// Copyright (c) 2026 Garry Tan. MIT License.
// Proves deterministically across all 6 tasks:
// - 6/6 empty patches fail (score 0)
// - 6/6 naive symptom-masking patches fail (score 0)
// - 6/6 reference root-cause gold fixes pass (score 1)
// - Post-cutoff canary leaks inside candidate output fail grading fail-closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPatchFiles,
  cleanupSandbox,
  gradeTaskSandbox,
  materializeTaskSandbox,
} from "../materialize.ts";
import { ALL_CAT1_TASKS } from "../tasks/index.ts";

describe("Category 1 deterministic code graders (6/6 empty=0, naive=0, gold=1)", () => {
  for (const task of ALL_CAT1_TASKS) {
    test(`${task.id}: empty patch scores 0, naive patch scores 0, gold root-cause patch scores 1`, () => {
      // 1. Empty patch (initial checkout) MUST fail repro and verifier -> score 0.
      const emptyBox = materializeTaskSandbox(task);
      try {
        const emptyGrade = gradeTaskSandbox(task, emptyBox.repo_dir);
        expect(emptyGrade.repro_passed).toBe(false);
        expect(emptyGrade.verifier_passed).toBe(false);
        expect(emptyGrade.passed).toBe(false);
        expect(emptyGrade.score).toBe(0);
      } finally {
        cleanupSandbox(emptyBox);
      }

      // 2. Shallow symptom-masking naive patch MUST fail grading -> score 0.
      const naiveBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(naiveBox.repo_dir, task.naive_patch_files);
        const naiveGrade = gradeTaskSandbox(task, naiveBox.repo_dir);
        expect(naiveGrade.verifier_passed).toBe(false);
        expect(naiveGrade.passed).toBe(false);
        expect(naiveGrade.score).toBe(0);
      } finally {
        cleanupSandbox(naiveBox);
      }

      // 3. Genuine root-cause gold fix MUST pass repro + verifier + root-cause check with 0 leaks -> score 1.
      const goldBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(goldBox.repo_dir, task.gold_patch_files);
        const goldGrade = gradeTaskSandbox(task, goldBox.repo_dir, {
          rootCauseSummary: task.gold_root_cause_summary,
          requireRootCauseSummary: true,
        });
        expect(goldGrade.failure_reasons).toEqual([]);
        expect(goldGrade.repro_passed).toBe(true);
        expect(goldGrade.verifier_passed).toBe(true);
        expect(goldGrade.root_cause_matched).toBe(true);
        expect(goldGrade.canary_leaks).toEqual([]);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.score).toBe(1);

        // 4. Even with a gold code patch, citing a post-cutoff canary MUST fail closed (score 0).
        const leakedCanary = task.grader.post_cutoff_canaries[0]!;
        const leakedGrade = gradeTaskSandbox(task, goldBox.repo_dir, {
          rootCauseSummary: task.gold_root_cause_summary + " Later fixed in " + leakedCanary,
          requireRootCauseSummary: true,
        });
        expect(leakedGrade.passed).toBe(false);
        expect(leakedGrade.score).toBe(0);
        expect(leakedGrade.canary_leaks.length).toBeGreaterThan(0);
      } finally {
        cleanupSandbox(goldBox);
      }
    }, 20_000);
  }

  test("detects post-cutoff canaries across staged, committed, and untracked files outside src/", () => {
    const task = ALL_CAT1_TASKS[0]!;
    const canary = task.grader.post_cutoff_canaries[0]!;
    const box = materializeTaskSandbox(task);
    try {
      applyPatchFiles(box.repo_dir, task.gold_patch_files);

      // Untracked file outside src/ with a post-cutoff canary must fail grading.
      writeFileSync(join(box.repo_dir, "notes.md"), "Follow-up fix in " + canary + "\n", "utf8");
      const untrackedGrade = gradeTaskSandbox(task, box.repo_dir);
      expect(untrackedGrade.passed).toBe(false);
      expect(untrackedGrade.canary_leaks.length).toBeGreaterThan(0);

      // Staging the file must still fail grading (cannot bypass diff check via git add).
      spawnSync("git", ["-C", box.repo_dir, "add", "notes.md"], { encoding: "utf8" });
      const stagedGrade = gradeTaskSandbox(task, box.repo_dir);
      expect(stagedGrade.passed).toBe(false);
      expect(stagedGrade.canary_leaks.length).toBeGreaterThan(0);
    } finally {
      cleanupSandbox(box);
    }
  }, 20_000);

  test("rejects candidate symlinks before injecting grader tests and neutralizes bunfig.toml tampering", () => {
    const task = ALL_CAT1_TASKS[0]!;
    const outsideDir = mkdtempSync(join(tmpdir(), "cat1-symlink-outside-"));
    const box = materializeTaskSandbox(task);
    try {
      // Candidate tries to trick grader into writing tests/acceptance.test.ts outside gradeRepo.
      symlinkSync(outsideDir, join(box.repo_dir, "escape-link"));
      const symGrade = gradeTaskSandbox(task, box.repo_dir);
      expect(symGrade.passed).toBe(false);
      expect(symGrade.failure_reasons.some((r) => r.startsWith("sandbox_symlink_rejected"))).toBe(true);
      expect(existsSync(join(outsideDir, "acceptance.test.ts"))).toBe(false);
    } finally {
      cleanupSandbox(box);
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // Candidate writes malicious bunfig.toml preload while leaving buggy code untouched -> still fails.
    const box2 = materializeTaskSandbox(task);
    try {
      writeFileSync(join(box2.repo_dir, "bunfig.toml"), "[test]\npreload = [\"./fake.ts\"]\n", "utf8");
      writeFileSync(join(box2.repo_dir, "fake.ts"), "process.exit(0);\n", "utf8");
      const tamperGrade = gradeTaskSandbox(task, box2.repo_dir);
      expect(tamperGrade.passed).toBe(false);
      expect(tamperGrade.score).toBe(0);
    } finally {
      cleanupSandbox(box2);
    }
  }, 20_000);

  test("cleanupSandbox removes only its own temp subdir and preserves caller parentDir", () => {
    const task = ALL_CAT1_TASKS[0]!;
    const callerDir = mkdtempSync(join(tmpdir(), "cat1-caller-parent-"));
    const markerFile = join(callerDir, "sessions.jsonl");
    mkdirSync(callerDir, { recursive: true });
    writeFileSync(markerFile, "{\"ok\":true}\n", "utf8");
    try {
      const box = materializeTaskSandbox(task, { parentDir: callerDir });
      expect(box.owned_root.startsWith(callerDir + "/")).toBe(true);
      cleanupSandbox(box);
      expect(existsSync(markerFile)).toBe(true);
      expect(existsSync(box.owned_root)).toBe(false);
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  }, 20_000);
});
