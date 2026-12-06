// Copyright (c) 2026 Garry Tan. MIT License.
// Proves deterministically across all 6 tasks:
// - 6/6 empty patches fail (score 0)
// - 6/6 naive symptom-masking patches fail (score 0)
// - 6/6 reference root-cause gold fixes pass (score 1)
// - Post-cutoff canary leaks inside candidate output fail grading fail-closed.

import { describe, expect, test } from "bun:test";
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
});
