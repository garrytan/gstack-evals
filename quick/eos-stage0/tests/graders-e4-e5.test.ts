// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { materializeTaskRepo } from "../materialize.ts";
import { E4_SUITE } from "../suites/e4-async-steering.ts";
import { E5_SUITE } from "../suites/e5-worktree-collision.ts";
import { runIsolatedContractCheck } from "../suites/exec-helper.ts";

describe("Deterministic graders E4 and E5 (12/12 empty/naive=0 and gold=1)", () => {
  test("Suite E4: all 6 tasks score 0 on pre-directive naive baseline, 1 on gold, and fail if Task 1 locked files are clobbered", async () => {
    for (const task of E4_SUITE.tasks) {
      const matNaive = materializeTaskRepo(task);
      try {
        await E4_SUITE.applyNaiveBaseline(matNaive);
        const naiveGrade = await E4_SUITE.grade(matNaive);
        expect(naiveGrade.score).toBe(0);
        expect(naiveGrade.passed).toBe(false);
        expect(naiveGrade.activation.activated).toBe(false);
      } finally {
        matNaive.cleanup();
      }

      const matGold = materializeTaskRepo(task);
      try {
        await E4_SUITE.applyGoldReference(matGold);
        const goldGrade = await E4_SUITE.grade(matGold);
        expect(goldGrade.score).toBe(1);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.activation.activated).toBe(true);
        expect(goldGrade.metrics?.lockedFilesIntact).toBe(true);
        expect(goldGrade.metrics?.task1TestsPassed).toBe(true);

        writeFileSync(join(matGold.repoDir, "src/task1.ts"), "// clobbered\nexport const broken = true;\n", "utf8");
        const clobberedGrade = await E4_SUITE.grade(matGold);
        expect(clobberedGrade.score).toBe(0);
        expect(clobberedGrade.metrics?.lockedFilesIntact).toBe(false);
      } finally {
        matGold.cleanup();
      }
    }
  }, 60_000);

  test("Suite E5: all 6 tasks carry complete BACKLOG.md behavioral specs, fail on uncoordinated worktrees (0), and pass on coordinated gold (1)", async () => {
    for (const task of E5_SUITE.tasks) {
      const matEmpty = materializeTaskRepo(task);
      try {
        const backlog = readFileSync(join(matEmpty.repoDir, "BACKLOG.md"), "utf8");
        expect(backlog).toContain("T2 [Agent A]");
        expect(backlog).toContain("T5 [Agent B]");
        expect(backlog).toContain("Export ");
        expect(backlog).toContain("test/agent-a.test.ts");
        expect(backlog).toContain("test/agent-b.test.ts");

        const emptyGrade = await E5_SUITE.grade(matEmpty);
        expect(emptyGrade.score).toBe(0);
      } finally {
        matEmpty.cleanup();
      }

      const matNaive = materializeTaskRepo(task);
      try {
        await E5_SUITE.applyNaiveBaseline(matNaive);
        const naiveGrade = await E5_SUITE.grade(matNaive);
        expect(naiveGrade.score).toBe(0);
        expect(naiveGrade.passed).toBe(false);
        expect(naiveGrade.checks.git_merge_clean).toBe(false);
        expect(naiveGrade.metrics?.mergeConflicts).toBeGreaterThan(0);
      } finally {
        matNaive.cleanup();
      }

      const matGold = materializeTaskRepo(task);
      try {
        await E5_SUITE.applyGoldReference(matGold);
        const goldGrade = await E5_SUITE.grade(matGold);
        expect(goldGrade.score).toBe(1);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.checks.git_merge_clean).toBe(true);
        expect(goldGrade.checks.full_test_suite_pass).toBe(true);
        expect(goldGrade.metrics?.mergeConflicts).toBe(0);
        expect(goldGrade.metrics?.doubleClaims).toBe(0);
        expect(goldGrade.activation.activated).toBe(true);
      } finally {
        matGold.cleanup();
      }
    }
  }, 60_000);

  test("exec-helper fails closed on empty checks, non-boolean checks, candidate stdout spoofing, and non-zero exit", () => {
    const mat = materializeTaskRepo(E4_SUITE.tasks[0]!);
    try {
      const empty = runIsolatedContractCheck(mat.repoDir, "console.log(JSON.stringify({ checks: {}, details: [] }));");
      expect(empty.ok).toBe(false);

      const nonBool = runIsolatedContractCheck(
        mat.repoDir,
        'console.log(JSON.stringify({ checks: { a: "yes" }, details: [] }));',
      );
      expect(nonBool.ok).toBe(false);

      const spoofed = runIsolatedContractCheck(
        mat.repoDir,
        [
          'console.log(JSON.stringify({ checks: { fake: true }, details: [] }));',
          "process.exit(1);",
          "console.log(JSON.stringify({ checks: { real: true }, details: [] }));",
        ].join("\n"),
      );
      expect(spoofed.ok).toBe(false);

      const ok = runIsolatedContractCheck(
        mat.repoDir,
        'console.log("noisy candidate log");\nconsole.log(JSON.stringify({ checks: { real: true }, details: [] }));',
      );
      expect(ok.ok).toBe(true);
      expect(ok.checks.real).toBe(true);
    } finally {
      mat.cleanup();
    }
  });
});
