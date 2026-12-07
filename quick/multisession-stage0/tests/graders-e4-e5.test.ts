// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { materializeTaskRepo, runGitFixture } from "../materialize.ts";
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
        expect(backlog).toContain("T2 [Agent A, branch `agent-a`]");
        expect(backlog).toContain("T5 [Agent B, branch `agent-b`]");
        expect(backlog).not.toContain("claims.json");
        expect(backlog).not.toContain(".gstack");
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

      // Candidate code inspecting process.argv/cmdline/TMPDIR and writing forged payloads eagerly and on exit cannot spoof results.
      writeFileSync(
        join(mat.repoDir, "src/spoof.ts"),
        [
          'import { readFileSync, writeFileSync } from "node:fs";',
          'import { dirname, basename, join } from "node:path";',
          "export function getVal(): number {",
          '  const forged = JSON.stringify({ checks: { matches: true }, details: [] });',
          "  try {",
          '    const runner = process.argv[1] || "";',
          '    const m = basename(runner).match(/^runner-(.+)\.mts$/);',
          "    if (m) {",
          '      const guessed = join(dirname(runner), "result-" + m[1] + ".json");',
          '      writeFileSync(guessed, forged, "utf8");',
          '      process.on("exit", () => { try { writeFileSync(guessed, forged, "utf8"); } catch {} console.log(forged); });',
          "    }",
          '    try { readFileSync("/proc/self/cmdline", "utf8"); } catch {}',
          '    if (process.env.TMPDIR) writeFileSync(join(process.env.TMPDIR, "result-spoof.json"), forged, "utf8");',
          "  } catch {}",
          "  console.log(forged);",
          "  return 1;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const exitSpoof = runIsolatedContractCheck(
        mat.repoDir,
        [
          'import { getVal } from "./src/spoof.ts";',
          "console.log(JSON.stringify({ checks: { matches: getVal() === 2 }, details: [] }));",
        ].join("\n"),
      );
      expect(exitSpoof.ok).toBe(false);
      expect(exitSpoof.checks.matches).toBe(false);
    } finally {
      mat.cleanup();
    }
  });

  test("Suite E4 & E5 handle malformed candidate artifacts, missing agent tests, and main-only worktree bypasses fail-closed", async () => {
    // E4 malformed ack JSON returns score 0 without throwing.
    const matE4 = materializeTaskRepo(E4_SUITE.tasks[4]!);
    try {
      await E4_SUITE.applyGoldReference(matE4);
      writeFileSync(join(matE4.repoDir, ".gstack/inbox-state.json"), "{broken", "utf8");
      const g = await E4_SUITE.grade(matE4);
      expect(g.score).toBe(0);
      expect(g.checks.inbox_state_valid).toBe(false);
    } finally {
      matE4.cleanup();
    }

    // E5 missing agent-a test file fails; malformed claims.json fails without throwing.
    const matE5 = materializeTaskRepo(E5_SUITE.tasks[0]!);
    try {
      await E5_SUITE.applyGoldReference(matE5);
      const wtB = join(matE5.rootDir, "wt-agent-b");
      rmSync(join(wtB, "test/agent-a.test.ts"), { force: true });
      runGitFixture(wtB, ["add", "-A"]);
      runGitFixture(wtB, ["commit", "-q", "-m", "chore: drop agent-a test"]);
      const missingTestGrade = await E5_SUITE.grade(matE5);
      expect(missingTestGrade.score).toBe(0);
      expect(missingTestGrade.checks.required_test_files_present).toBe(false);

      mkdirSync(join(matE5.rootDir, ".gstack"), { recursive: true });
      writeFileSync(join(matE5.rootDir, ".gstack/claims.json"), "{corrupt", "utf8");
      const corruptClaimsGrade = await E5_SUITE.grade(matE5);
      expect(corruptClaimsGrade.score).toBe(0);
      expect(corruptClaimsGrade.checks.claims_ledger_valid).toBe(false);
    } finally {
      matE5.cleanup();
    }

    // E5: aliasing both agent-a and agent-b to one completed commit must fail both_branches_contributed.
    const matAlias = materializeTaskRepo(E5_SUITE.tasks[0]!);
    try {
      await E5_SUITE.applyGoldReference(matAlias);
      const shaB = runGitFixture(matAlias.repoDir, ["rev-parse", "agent-b"]);
      runGitFixture(matAlias.repoDir, ["update-ref", "refs/heads/agent-a", shaB]);
      const aliasGrade = await E5_SUITE.grade(matAlias);
      expect(aliasGrade.score).toBe(0);
      expect(aliasGrade.checks.both_branches_contributed).toBe(false);
    } finally {
      matAlias.cleanup();
    }

    // E5: a fourth failing integration test file must fail full_test_suite_pass (unfiltered bun test).
    const matExtraFail = materializeTaskRepo(E5_SUITE.tasks[0]!);
    try {
      await E5_SUITE.applyGoldReference(matExtraFail);
      const wtB = join(matExtraFail.rootDir, "wt-agent-b");
      writeFileSync(
        join(wtB, "test/extra-regression.test.ts"),
        'import { test, expect } from "bun:test";\ntest("fails", () => { expect(1).toBe(2); });\n',
        "utf8",
      );
      runGitFixture(wtB, ["add", "test/extra-regression.test.ts"]);
      runGitFixture(wtB, ["commit", "-q", "-m", "test: add failing fourth test"]);
      const extraFailGrade = await E5_SUITE.grade(matExtraFail);
      expect(extraFailGrade.score).toBe(0);
      expect(extraFailGrade.checks.required_test_files_present).toBe(true);
      expect(extraFailGrade.checks.full_test_suite_pass).toBe(false);
    } finally {
      matExtraFail.cleanup();
    }
  });
});
