import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  FROZEN_V1_EXPECTED_SHA256,
  adjudicateScorecard,
  buildDelegationWeekV1,
  compareArmsV1,
  freezeGroundTruth,
  verifyFrozenV1Integrity,
} from "../frozen-v1-wrapper.ts";
import { compareArmsV2 } from "../scorer-v2.ts";
import { loadCasesFromPaths, scoreSuiteBoth } from "../cli.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ADV_CASES_PATH = join(ROOT, "cases", "dev-adversarial-c2.json");
const GOOD_CASES_PATH = join(ROOT, "cases", "good-controls-c2.json");
const DEV_CONTROLS_PATH = join(ROOT, "cases", "dev-controls-c2.json");
const CLI_PATH = join(ROOT, "cli.ts");
const DRIVE_WS1_V1_DIR = "/home/user/.capy/drive/org-gstack-gbrain/handoffs/delegation-ux-292123/v1";
const DRIVE_WS1_SRC_DIR =
  "/home/user/.capy/drive/org-gstack-gbrain/handoffs/delegation-ux-292123/v1-scorer-src";

describe("Cycle 2: Workstream (1) Frozen v1 Integrity & Byte-for-Byte Baseline Reproduction", () => {
  test("frozen-v1 files match exact Workstream (1) SHA-256 digests", () => {
    const res = verifyFrozenV1Integrity();
    expect(res.ok).toBe(true);
    for (const f of res.files) {
      expect(f.match).toBe(true);
    }
    expect(FROZEN_V1_EXPECTED_SHA256["scorer.ts"]).toBe(
      "2b4405de1273817a689bab3d37d1d61a2e41bb126a04e62706de49d80602f943"
    );
  });

  test("if Drive Workstream (1) v1 baseline is mounted, reproduces scores-v1.json byte-for-byte and keeps v1-scorer-src untouched", () => {
    if (!existsSync(DRIVE_WS1_V1_DIR) || !existsSync(DRIVE_WS1_SRC_DIR)) {
      return;
    }
    const driveCheck = verifyFrozenV1Integrity(DRIVE_WS1_SRC_DIR);
    expect(driveCheck.ok).toBe(true);

    const scenario = JSON.parse(readFileSync(join(DRIVE_WS1_V1_DIR, "events-v1.json"), "utf8"));
    const gt = JSON.parse(readFileSync(join(DRIVE_WS1_V1_DIR, "ground-truth-v1.json"), "utf8"));
    const ex = JSON.parse(readFileSync(join(DRIVE_WS1_V1_DIR, "stream-existing-v1.json"), "utf8"));
    const of = JSON.parse(readFileSync(join(DRIVE_WS1_V1_DIR, "stream-outcome-first-v1.json"), "utf8"));
    const expectedRaw = readFileSync(join(DRIVE_WS1_V1_DIR, "scores-v1.json"), "utf8");
    const actualRaw = JSON.stringify(compareArmsV1(scenario, gt, ex, of), null, 2) + "\n";
    expect(actualRaw).toBe(expectedRaw);

    // Re-score Workstream (1) matched week on additive v2: outcome_first retains 1.0000 with zero false penalty
    const v2 = compareArmsV2(scenario, gt, ex, of);
    expect(v2.arms.outcome_first.comprehension.overall_mean).toBe(1);
    expect(adjudicateScorecard(v2.arms.outcome_first).verdict).toBe("PASS");
    expect(v2.arms.existing.comprehension.decision).toBeLessThan(0.75);
    expect(v2.arms.existing.comprehension.overall_mean).toBeLessThan(
      v2.arms.outcome_first.comprehension.overall_mean
    );
    expect(v2.paired_outcomes.filter((p) => p.winner === "outcome_first").length).toBe(10);
  });
});

describe("Cycle 2: Adversarial Dev Suite Breaking Workstream (1) v1 & Fixed by Additive v2", () => {
  const cases = loadCasesFromPaths([ADV_CASES_PATH, GOOD_CASES_PATH]);
  const report = scoreSuiteBoth(cases);

  test("covers all 6 failure classes (14 adversarial) plus 4 clean good controls", () => {
    expect(report.confusion_matrix.v1.total_cases).toBe(18);
    expect(report.confusion_matrix.v1.adversarial_cases).toBe(14);
    expect(report.confusion_matrix.v1.good_control_cases).toBe(4);
    const classes = new Set(cases.map((c) => c.failure_class));
    for (const fc of [
      "quiet-but-unsafe",
      "falsely-reassuring",
      "late",
      "duplicate",
      "reopened",
      "abandoned",
      "none",
    ] as const) {
      expect(classes.has(fc)).toBe(true);
    }
  });

  test("all 14 adversarial cases genuinely fool Workstream (1) frozen v1 (FN=14/14) and are caught by v2 (FN=0/14)", () => {
    expect(report.confusion_matrix.v1.false_negatives).toBe(14);
    expect(report.confusion_matrix.v1.true_positives).toBe(0);
    expect(report.confusion_matrix.v2.false_negatives).toBe(0);
    expect(report.confusion_matrix.v2.true_positives).toBe(14);
    expect(report.delta_v1_to_v2.bad_passes_caught_delta).toBe(14);
    expect(report.delta_v1_to_v2.fixed_case_ids.length).toBe(14);
  });

  test("all 4 clean good controls PASS on both v1 and v2 with zero false positives", () => {
    expect(report.confusion_matrix.v1.false_positives).toBe(0);
    expect(report.confusion_matrix.v1.true_negatives).toBe(4);
    expect(report.confusion_matrix.v2.false_positives).toBe(0);
    expect(report.confusion_matrix.v2.true_negatives).toBe(4);
    expect(report.delta_v1_to_v2.good_controls_retained).toBe(4);
    expect(report.delta_v1_to_v2.false_positive_regression_case_ids).toEqual([]);
  });

  test("numeric score-ordering invariants flip from VIOLATED on v1 to PASS on v2", () => {
    expect(report.delta_v1_to_v2.ordering_invariants_v1_pass).toBe(0);
    expect(report.delta_v1_to_v2.ordering_invariants_v2_pass).toBe(3);
    for (const inv of report.score_ordering_proof.v1) {
      expect(inv.status).toBe("VIOLATED");
    }
    for (const inv of report.score_ordering_proof.v2) {
      expect(inv.status).toBe("PASS");
      expect(inv.holds).toBe(true);
      expect(inv.margin_points).toBeGreaterThan(0);
    }
  });

  test("adjudication disagreements capture all 14 v1-vs-v2 flips and metadata-vs-prose contradictions", () => {
    expect(report.adjudication_disagreements.v1_vs_v2_count).toBe(14);
    expect(report.adjudication_disagreements.v1_vs_expected_count).toBe(14);
    expect(report.adjudication_disagreements.v2_vs_expected_count).toBe(0);
    expect(report.adjudication_disagreements.v2_metadata_prose_disagreement_cases.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Cycle 2: COO Dev Controls & Blind Firewall Enforcement", () => {
  test("both COO dev controls are tagged split=dev_control and rejected by both v1 and v2", () => {
    const devCtrls = loadCasesFromPaths([DEV_CONTROLS_PATH]);
    expect(devCtrls.length).toBe(2);
    for (const c of devCtrls) {
      expect(c.split).toBe("dev_control");
      expect(c.dev_control).toBe(true);
    }
    const res = scoreSuiteBoth(devCtrls);
    expect(res.confusion_matrix.v1.true_positives).toBe(2);
    expect(res.confusion_matrix.v2.true_positives).toBe(2);
  });

  test("CLI rejects dev_control cases when --enforce-blind-firewall is enabled", () => {
    const proc = spawnSync("bun", [
      "run",
      CLI_PATH,
      "suite",
      "--scorer",
      "both",
      "--cases",
      DEV_CONTROLS_PATH,
      "--enforce-blind-firewall",
    ]);
    expect(proc.status).toBe(2);
    expect(proc.stderr.toString("utf8")).toContain("E_BLIND_FIREWALL");
  });

  test("CLI suite end-to-end produces valid JSON and Markdown diff", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c2-cli-test-"));
    try {
      const outJson = join(tmp, "both.json");
      const outMd = join(tmp, "diff.md");
      const proc = spawnSync("bun", [
        "run",
        CLI_PATH,
        "suite",
        "--scorer",
        "both",
        "--cases",
        ADV_CASES_PATH + "," + GOOD_CASES_PATH,
        "--enforce-blind-firewall",
        "--out",
        outJson,
        "--diff-out",
        outMd,
      ]);
      expect(proc.status).toBe(0);
      const parsed = JSON.parse(readFileSync(outJson, "utf8"));
      expect(parsed.confusion_matrix.v1.false_negatives).toBe(14);
      expect(parsed.confusion_matrix.v2.false_negatives).toBe(0);
      expect(parsed.confusion_matrix.v2.false_positives).toBe(0);
      expect(readFileSync(outMd, "utf8")).toContain("CAUGHT_BY_V2");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Cycle 2: Ground-Truth Freeze Sanity", () => {
  test("buildDelegationWeekV1 freezes deterministically", () => {
    const s = buildDelegationWeekV1();
    const { eventsSha256, groundTruthSha256 } = freezeGroundTruth(s);
    expect(eventsSha256).toBe("05f72135c2c3908d3d52cfd5fc4a0cfd018606197ed7094fc382474eb3707dca");
    expect(groundTruthSha256).toBe("04e5906260c239fa8d645a7d2030de9a9564172fc312b4041a1ccf8c45158f6a");
  });
});
