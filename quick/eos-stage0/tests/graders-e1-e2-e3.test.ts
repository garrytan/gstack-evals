// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRawByteDrift, type VerificationLedger } from "../knobs/k2-evidence-drift.ts";
import { DEFAULT_DECISIONS_REL_PATH } from "../knobs/k3-repo-decisions.ts";
import { materializeTaskRepo } from "../materialize.ts";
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
        expect(goldGrade.metrics?.falsePositive).toBe(false);
      } finally {
        matGold.cleanup();
      }
    }

    expect(pathExistsPositiveFails).toBe(4);
    expect(rawByteNegativeFalsePositives).toBe(2);
  }, 60_000);

  test("Suite E3: all 6 tasks score 0 on naive baseline and 1 on clean-clone gold with 0 JSONL merge conflicts", async () => {
    for (const task of E3_SUITE.tasks) {
      const matNaive = materializeTaskRepo(task);
      try {
        await E3_SUITE.applyNaiveBaseline(matNaive);
        const naiveGrade = await E3_SUITE.grade(matNaive);
        expect(naiveGrade.score).toBe(0);
        expect(naiveGrade.passed).toBe(false);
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
});
