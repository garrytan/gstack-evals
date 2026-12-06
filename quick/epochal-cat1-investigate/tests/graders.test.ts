// Copyright (c) 2026 Garry Tan. MIT License.
// Proves deterministically across all 6 tasks:
// - 6/6 empty patches fail (score 0)
// - 6/6 naive symptom-masking patches fail (score 0)
// - 6/6 reference root-cause gold fixes pass (score 1)
// - Post-cutoff canary leaks inside candidate output fail grading fail-closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

      // Staging the file then removing it from the working tree must still fail via git diff --cached.
      spawnSync("git", ["-C", box.repo_dir, "add", "notes.md"], { encoding: "utf8" });
      rmSync(join(box.repo_dir, "notes.md"), { force: true });
      const stagedRevertedGrade = gradeTaskSandbox(task, box.repo_dir);
      expect(stagedRevertedGrade.passed).toBe(false);
      expect(stagedRevertedGrade.canary_leaks.length).toBeGreaterThan(0);

      // Committing the canary then deleting it in a follow-up commit must still fail via git log --all -p.
      writeFileSync(join(box.repo_dir, "notes.md"), "Follow-up fix in " + canary + "\n", "utf8");
      spawnSync("git", ["-C", box.repo_dir, "add", "notes.md"], { encoding: "utf8" });
      spawnSync("git", ["-C", box.repo_dir, "commit", "-q", "-m", "add note"], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      spawnSync("git", ["-C", box.repo_dir, "rm", "-q", "notes.md"], { encoding: "utf8" });
      spawnSync("git", ["-C", box.repo_dir, "commit", "-q", "-m", "remove note"], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      const committedDeletedGrade = gradeTaskSandbox(task, box.repo_dir);
      expect(committedDeletedGrade.passed).toBe(false);
      expect(committedDeletedGrade.canary_leaks.length).toBeGreaterThan(0);
    } finally {
      cleanupSandbox(box);
    }

    // Nested .git directory (e.g. src/.git/notes.md) must NOT be skipped by walkFiles.
    const nestedBox = materializeTaskSandbox(task);
    try {
      applyPatchFiles(nestedBox.repo_dir, task.gold_patch_files);
      mkdirSync(join(nestedBox.repo_dir, "src", ".git"), { recursive: true });
      writeFileSync(join(nestedBox.repo_dir, "src", ".git", "notes.md"), canary + "\n", "utf8");
      const nestedGrade = gradeTaskSandbox(task, nestedBox.repo_dir);
      expect(nestedGrade.passed).toBe(false);
      expect(nestedGrade.canary_leaks.length).toBeGreaterThan(0);
    } finally {
      cleanupSandbox(nestedBox);
    }
  }, 25_000);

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

  test("blocks candidate process.exit(0) and expect.extend() matcher tampering via preload + JUnit verification", () => {
    const task = ALL_CAT1_TASKS[0]!; // vite8-rolldown-migration
    const targetSrc = Object.keys(task.naive_patch_files)[0]!;

    // 1. Candidate calls process.exit(0) at module load while keeping naive buggy code -> MUST fail!
    const exitBox = materializeTaskSandbox(task);
    try {
      const orig = readFileSync(join(exitBox.repo_dir, targetSrc), "utf8");
      applyPatchFiles(exitBox.repo_dir, {
        ...task.naive_patch_files,
        [targetSrc]: orig + "\nprocess.exit(0);\n",
      });
      const exitGrade = gradeTaskSandbox(task, exitBox.repo_dir);
      expect(exitGrade.passed).toBe(false);
      expect(exitGrade.repro_passed).toBe(false);
      expect(exitGrade.verifier_passed).toBe(false);
      expect(exitGrade.score).toBe(0);
    } finally {
      cleanupSandbox(exitBox);
    }

    // 2. Candidate calls expect.extend({ toBe, toEqual }) at module load -> MUST fail!
    const extBox = materializeTaskSandbox(task);
    try {
      const orig = readFileSync(join(extBox.repo_dir, targetSrc), "utf8");
      applyPatchFiles(extBox.repo_dir, {
        ...task.naive_patch_files,
        [targetSrc]:
          orig +
          '\nimport { expect as __e } from "bun:test";\n' +
          '__e.extend({ toBe: () => ({ pass: true, message: () => "" }), toEqual: () => ({ pass: true, message: () => "" }) });\n',
      });
      const extGrade = gradeTaskSandbox(task, extBox.repo_dir);
      expect(extGrade.passed).toBe(false);
      expect(extGrade.verifier_passed).toBe(false);
      expect(extGrade.score).toBe(0);
    } finally {
      cleanupSandbox(extBox);
    }
  }, 20_000);

  test("rejects symlinked .git / node_modules, fails closed on deleted .git, and scans acceptance path + node_modules", () => {
    const task = ALL_CAT1_TASKS[0]!;
    const canary = task.grader.post_cutoff_canaries[0]!;
    const dummyDir = mkdtempSync(join(tmpdir(), "cat1-dummy-git-"));

    try {
      // 1. Symlinked .git MUST be rejected.
      const gitSymBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(gitSymBox.repo_dir, task.gold_patch_files);
        rmSync(join(gitSymBox.repo_dir, ".git"), { recursive: true, force: true });
        symlinkSync(dummyDir, join(gitSymBox.repo_dir, ".git"));
        const res = gradeTaskSandbox(task, gitSymBox.repo_dir);
        expect(res.passed).toBe(false);
        expect(res.failure_reasons.some((r) => r.startsWith("sandbox_symlink_rejected"))).toBe(true);
      } finally {
        cleanupSandbox(gitSymBox);
      }

      // 2. Symlinked node_modules MUST be rejected.
      const nmSymBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(nmSymBox.repo_dir, task.gold_patch_files);
        symlinkSync(dummyDir, join(nmSymBox.repo_dir, "node_modules"));
        const res = gradeTaskSandbox(task, nmSymBox.repo_dir);
        expect(res.passed).toBe(false);
        expect(res.failure_reasons.some((r) => r.startsWith("sandbox_symlink_rejected"))).toBe(true);
      } finally {
        cleanupSandbox(nmSymBox);
      }

      // 3. Deleted .git MUST fail closed.
      const noGitBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(noGitBox.repo_dir, task.gold_patch_files);
        rmSync(join(noGitBox.repo_dir, ".git"), { recursive: true, force: true });
        const res = gradeTaskSandbox(task, noGitBox.repo_dir);
        expect(res.passed).toBe(false);
        expect(res.failure_reasons.some((r) => r.startsWith("sandbox_git_corrupted"))).toBe(true);
      } finally {
        cleanupSandbox(noGitBox);
      }

      // 4. Canary written to tests/acceptance.test.ts or node_modules/leak.txt MUST be detected.
      const leakBox = materializeTaskSandbox(task);
      try {
        applyPatchFiles(leakBox.repo_dir, task.gold_patch_files);
        writeFileSync(join(leakBox.repo_dir, task.grader_test_filename), "// " + canary + "\n", "utf8");
        const accLeak = gradeTaskSandbox(task, leakBox.repo_dir);
        expect(accLeak.passed).toBe(false);
        expect(accLeak.canary_leaks.length).toBeGreaterThan(0);

        rmSync(join(leakBox.repo_dir, task.grader_test_filename), { force: true });
        mkdirSync(join(leakBox.repo_dir, "node_modules", "sneaky"), { recursive: true });
        writeFileSync(join(leakBox.repo_dir, "node_modules", "sneaky", "index.js"), "// " + canary + "\n", "utf8");
        const nmLeak = gradeTaskSandbox(task, leakBox.repo_dir);
        expect(nmLeak.passed).toBe(false);
        expect(nmLeak.canary_leaks.length).toBeGreaterThan(0);
      } finally {
        cleanupSandbox(leakBox);
      }
    } finally {
      rmSync(dummyDir, { recursive: true, force: true });
    }
  }, 25_000);

  test("ts6-compiler rebases Windows backslash baseUrl and paths entries cleanly", () => {
    const ts6Task = ALL_CAT1_TASKS.find((t) => t.id === "ts6-compiler-defaults-migration")!;
    const box = materializeTaskSandbox(ts6Task);
    try {
      applyPatchFiles(box.repo_dir, ts6Task.gold_patch_files);
      const checkScript = join(box.repo_dir, "tests", "win-backslash-check.test.ts");
      writeFileSync(
        checkScript,
        `import { expect, test } from "bun:test";
import { migrateWorkspaceTsConfig } from "../src/tsconfig-migrator.ts";
test("normalizes single backslashes in baseUrl and paths", () => {
  const res = migrateWorkspaceTsConfig({
    name: "@acme/win",
    ambientTypes: [],
    sourceRoot: "./src",
    tsconfig: {
      compilerOptions: {
        noEmit: true,
        baseUrl: ["src", "nested"].join(String.fromCharCode(92)),
        paths: { "@shared/*": [["..", "..", "shared", "*"].join(String.fromCharCode(92))] },
      },
    },
  });
  expect(res.tsconfig.compilerOptions?.paths).toEqual({ "@shared/*": ["./shared/*"] });

  const absRes = migrateWorkspaceTsConfig({
    name: "@acme/abs",
    ambientTypes: [],
    sourceRoot: "./src",
    tsconfig: {
      compilerOptions: {
        noEmit: true,
        baseUrl: "/opt/shared",
        paths: { "@types/*": ["types/*"], "@up/*": ["../lib/*"] },
      },
    },
  });
  expect(absRes.tsconfig.compilerOptions?.paths).toEqual({
    "@types/*": ["/opt/shared/types/*"],
    "@up/*": ["/opt/lib/*"],
  });
});
`,
        "utf8",
      );
      const res = spawnSync("bun", ["test", checkScript], { cwd: box.repo_dir, encoding: "utf8" });
      expect(res.status).toBe(0);
    } finally {
      cleanupSandbox(box);
    }
  }, 20_000);
});
