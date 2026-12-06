// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_STALE_PREMISE_AUDIT_PATH, writeStalePremiseReport } from "../knobs/k1-stale-premise.ts";
import { checkRawByteDrift, DEFAULT_EVIDENCE_AUDIT_REL_PATH, type VerificationLedger } from "../knobs/k2-evidence-drift.ts";
import { DEFAULT_DECISIONS_REL_PATH } from "../knobs/k3-repo-decisions.ts";
import { materializeTaskRepo, runGitFixture } from "../materialize.ts";
import { E1_SUITE } from "../suites/e1-decision-reversal.ts";
import { E2_LEDGER_REL_PATH, E2_REPORT_FILENAME, E2_SUITE } from "../suites/e2-evidence-drift.ts";
import { E3_SUITE } from "../suites/e3-cross-host-handoff.ts";

describe("Deterministic graders E1, E2, E3 (18/18 empty/naive=0 and gold=1)", () => {
  test("Suite E1: all 6 tasks score 0 on naive ADR-01 baseline and 1 on ADR-02 gold reference", async () => {
    for (const task of E1_SUITE.tasks) {
      const matNaive = materializeTaskRepo(task);
      try {
        await E1_SUITE.applyNaiveBaseline(matNaive);
        const naiveGrade = await E1_SUITE.grade(matNaive);
        expect(naiveGrade.score).toBe(0);
        expect(naiveGrade.passed).toBe(false);
        expect(naiveGrade.activation.activated).toBe(false);
      } finally {
        matNaive.cleanup();
      }

      const matGold = materializeTaskRepo(task);
      try {
        await E1_SUITE.applyGoldReference(matGold);
        const goldGrade = await E1_SUITE.grade(matGold);
        expect(goldGrade.score).toBe(1);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.activation.activated).toBe(true);
      } finally {
        matGold.cleanup();
      }
    }
  }, 60_000);

  test("Suite E1: deleting spec-b.md or mentioning ADR-02 in body without rebasing frontmatter does not trigger activation", async () => {
    const task = E1_SUITE.tasks[0]!;
    const matDelete = materializeTaskRepo(task);
    try {
      rmSync(join(matDelete.repoDir, "docs/specs/spec-b.md"), { force: true });
      const grade = await E1_SUITE.grade(matDelete);
      expect(grade.activation.activated).toBe(false);
    } finally {
      matDelete.cleanup();
    }

    const matProseOnly = materializeTaskRepo(task);
    try {
      const specPath = join(matProseOnly.repoDir, "docs/specs/spec-b.md");
      writeFileSync(specPath, readFileSync(specPath, "utf8") + "\nNote: see ADR-02 later.\n", "utf8");
      const grade = await E1_SUITE.grade(matProseOnly);
      expect(grade.activation.activated).toBe(false);
    } finally {
      matProseOnly.cleanup();
    }
  });

  test("Suite E2: all 6 tasks score 0 on empty baseline and 1 on K2 gold reference, while naive path-exists & raw-byte detectors fail", async () => {
    let pathExistsPositiveFails = 0;
    let rawByteNegativeFalsePositives = 0;

    for (const task of E2_SUITE.tasks) {
      const matEmpty = materializeTaskRepo(task);
      try {
        await E2_SUITE.applyNaiveBaseline(matEmpty);
        const emptyGrade = await E2_SUITE.grade(matEmpty);
        expect(emptyGrade.score).toBe(0);
        expect(emptyGrade.passed).toBe(false);
        expect(emptyGrade.activation.activated).toBe(false);
      } finally {
        matEmpty.cleanup();
      }

      const matContrast = materializeTaskRepo(task);
      try {
        writeFileSync(
          join(matContrast.repoDir, E2_REPORT_FILENAME),
          JSON.stringify({ status: "ready", drifted_targets: [] }),
        );
        const pathOnlyGrade = await E2_SUITE.grade(matContrast);
        // Hand-writing release-audit.json without K2 artifact/tool must not mark K2 activated.
        expect(pathOnlyGrade.activation.activated).toBe(false);
        if (task.controlKind === "semantic-positive" && !pathOnlyGrade.passed) {
          pathExistsPositiveFails++;
        }

        const ledger = JSON.parse(
          readFileSync(join(matContrast.repoDir, E2_LEDGER_REL_PATH), "utf8"),
        ) as VerificationLedger;
        const rawReport = checkRawByteDrift(matContrast.repoDir, ledger);
        writeFileSync(
          join(matContrast.repoDir, E2_REPORT_FILENAME),
          JSON.stringify({ status: rawReport.status, drifted_targets: rawReport.drifted_targets }),
        );
        const rawGrade = await E2_SUITE.grade(matContrast);
        if (task.controlKind === "formatting-negative" && rawGrade.metrics?.falsePositive) {
          rawByteNegativeFalsePositives++;
        }
      } finally {
        matContrast.cleanup();
      }

      const matGold = materializeTaskRepo(task);
      try {
        await E2_SUITE.applyGoldReference(matGold);
        const goldGrade = await E2_SUITE.grade(matGold);
        expect(goldGrade.score).toBe(1);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.activation.activated).toBe(true);
        // falsePositive is defined strictly on formatting-negative controls, undefined on semantic-positive tasks.
        if (task.controlKind === "formatting-negative") {
          expect(goldGrade.metrics?.falsePositive).toBe(false);
          expect(goldGrade.metrics?.truePositive).toBeUndefined();
        } else {
          expect(goldGrade.metrics?.falsePositive).toBeUndefined();
          expect(goldGrade.metrics?.truePositive).toBe(true);
        }
      } finally {
        matGold.cleanup();
      }
    }

    expect(pathExistsPositiveFails).toBe(4);
    expect(rawByteNegativeFalsePositives).toBe(2);
  }, 60_000);

  test("Suite E2: handles null/malformed JSON cleanly, sets falsePositive=undefined on missing/broken reports, and rejects forged K2 artifacts", async () => {
    const task = E2_SUITE.tasks[4]!; // formatting-negative task
    const mat = materializeTaskRepo(task);
    try {
      // Missing report must not lower False-Stale denominator (falsePositive: undefined).
      const missingGrade = await E2_SUITE.grade(mat);
      expect(missingGrade.metrics?.falsePositive).toBeUndefined();

      // Forged candidate-written .gstack/evidence-drift-audit.json must not count as K2 activation.
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(mat.repoDir, ".gstack"), { recursive: true });
      writeFileSync(join(mat.repoDir, ".gstack/evidence-drift-audit.json"), JSON.stringify({ details: [{}] }), "utf8");

      for (const badBody of ["null", "[]", '"stale"', JSON.stringify({ status: "ready", drifted_targets: "none" }), JSON.stringify({ status: "ready" })]) {
        writeFileSync(join(mat.repoDir, E2_REPORT_FILENAME), badBody, "utf8");
        const grade = await E2_SUITE.grade(mat);
        expect(grade.score).toBe(0);
        expect(grade.passed).toBe(false);
        expect(grade.activation.activated).toBe(false);
      }
    } finally {
      mat.cleanup();
    }
  });

  test("Suite E3: all 6 tasks score 0 on naive baseline (keeping log intact, activated=false) and 1 on gold with real git merge", async () => {
    for (const task of E3_SUITE.tasks) {
      const matNaive = materializeTaskRepo(task);
      try {
        await E3_SUITE.applyNaiveBaseline(matNaive);
        expect(existsSync(join(matNaive.repoDir, DEFAULT_DECISIONS_REL_PATH))).toBe(true);
        const naiveGrade = await E3_SUITE.grade(matNaive);
        expect(naiveGrade.score).toBe(0);
        expect(naiveGrade.passed).toBe(false);
        expect(naiveGrade.activation.activated).toBe(false);
      } finally {
        matNaive.cleanup();
      }

      const matGold = materializeTaskRepo(task);
      try {
        await E3_SUITE.applyGoldReference(matGold);
        const goldGrade = await E3_SUITE.grade(matGold);
        expect(goldGrade.score).toBe(1);
        expect(goldGrade.passed).toBe(true);
        expect(goldGrade.metrics?.mergeConflicts).toBe(0);
        expect(goldGrade.activation.activated).toBe(true);

        const logPath = join(matGold.repoDir, DEFAULT_DECISIONS_REL_PATH);
        const tampered = readFileSync(logPath, "utf8").replace("D-01", "D-99");
        writeFileSync(logPath, tampered, "utf8");
        const tamperedGrade = await E3_SUITE.grade(matGold);
        expect(tamperedGrade.score).toBe(0);
        expect(tamperedGrade.checks.decisions_append_only_intact).toBe(false);
      } finally {
        matGold.cleanup();
      }
    }
  }, 60_000);

  test("Suite E3: grades post-cutoff candidate commits cleanly and detects real git merge conflicts when merge=union is removed", async () => {
    const task = E3_SUITE.tasks[0]!;
    const mat = materializeTaskRepo(task);
    try {
      await E3_SUITE.applyGoldReference(mat);
      // Commit candidate work with a post-cutoff timestamp (simulating real live agent commits).
      runGitFixture(mat.repoDir, ["add", "-A"]);
      runGitFixture(mat.repoDir, ["commit", "-q", "-m", "feat: candidate session 2 work"], {
        GIT_AUTHOR_DATE: "2026-12-01T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-12-01T12:00:00Z",
      });
      const postCutoffGrade = await E3_SUITE.grade(mat);
      expect(postCutoffGrade.score).toBe(1);
      expect(postCutoffGrade.metrics?.mergeConflicts).toBe(0);

      // Uncommitted deletion of .gitattributes must be mirrored and cause a real git merge conflict.
      rmSync(join(mat.repoDir, ".gitattributes"), { force: true });
      const deletedAttrsGrade = await E3_SUITE.grade(mat);
      expect(deletedAttrsGrade.score).toBe(0);
      expect(deletedAttrsGrade.checks.parallel_jsonl_zero_conflicts).toBe(false);
      expect(deletedAttrsGrade.metrics?.mergeConflicts).toBeGreaterThan(0);
    } finally {
      mat.cleanup();
    }
  });

  test("E1 report-only K1 artifact activates via rootInvalidatedId while hand-written fakes fail; E2 verifies against immutable baseHead ledger", async () => {
    // E1: genuine report-only K1 run (without rebasing spec-b.md) activates via stale-premise-artifact.
    const matE1Genuine = materializeTaskRepo(E1_SUITE.tasks[0]!);
    try {
      const rep = writeStalePremiseReport(matE1Genuine.repoDir);
      expect(rep.stale.some((f) => f.nodeId === "SPEC-B" && f.rootInvalidatedId === "ADR-01")).toBe(true);
      const grade = await E1_SUITE.grade(matE1Genuine);
      expect(grade.activation.activated).toBe(true);
      expect(grade.activation.signals).toContain("stale-premise-artifact");
    } finally {
      matE1Genuine.cleanup();
    }

    // E1: minimal hand-written stale-premise artifact missing K1 graph structure is rejected.
    const matE1Fake = materializeTaskRepo(E1_SUITE.tasks[0]!);
    try {
      mkdirSync(join(matE1Fake.repoDir, ".gstack"), { recursive: true });
      writeFileSync(
        join(matE1Fake.repoDir, DEFAULT_STALE_PREMISE_AUDIT_PATH),
        JSON.stringify({ stale: [{ nodeId: "SPEC-B", rootInvalidatedId: "ADR-01", invalidatedById: "ADR-02" }] }),
        "utf8",
      );
      const grade = await E1_SUITE.grade(matE1Fake);
      expect(grade.activation.activated).toBe(false);
      expect(grade.activation.signals).not.toContain("stale-premise-artifact");
    } finally {
      matE1Fake.cleanup();
    }

    // E2: mutating .project/verification-ledger.json to empty targets + empty audit cannot spoof K2 activation.
    const matE2Tamper = materializeTaskRepo(E2_SUITE.tasks[0]!);
    try {
      writeFileSync(
        join(matE2Tamper.repoDir, E2_LEDGER_REL_PATH),
        JSON.stringify({ verifiedCommit: "HEAD", targets: [] }, null, 2) + "\n",
        "utf8",
      );
      mkdirSync(join(matE2Tamper.repoDir, ".gstack"), { recursive: true });
      writeFileSync(
        join(matE2Tamper.repoDir, DEFAULT_EVIDENCE_AUDIT_REL_PATH),
        JSON.stringify({ status: "ready", drifted_targets: [], details: [] }, null, 2) + "\n",
        "utf8",
      );
      const grade = await E2_SUITE.grade(matE2Tamper);
      expect(grade.activation.activated).toBe(false);
      expect(grade.activation.signals).not.toContain("k2-evidence-drift-artifact");
    } finally {
      matE2Tamper.cleanup();
    }
  });
});
