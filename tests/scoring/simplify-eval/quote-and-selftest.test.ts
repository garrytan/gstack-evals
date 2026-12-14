// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for standalone all-in USD quote, 24-check planted-bug selftest,
// module isolation, and public-repo hygiene.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeSimplifyEvalQuote,
  PAIRED_CONDITIONS,
  runSimplifyEvalSelftest,
  SIMPLIFY_EVAL_CONTRACT,
  SIMPLIFY_EVAL_CONTRACT_SHA256,
  validateQuoteBudgetPolicy,
} from "../../../src/scoring/simplify-eval/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

describe("standalone all-in USD quote (priced strictly from src/runner/pricing/prices.ts)", () => {
  test("Stage-0 stays under $25 with <=10% pilot share per condition, $0 judge, $0 budget transfer", () => {
    const q = computeSimplifyEvalQuote();
    expect(validateQuoteBudgetPolicy(q)).toEqual({ ok: true, errors: [] });
    expect(q.llm_eval_judge_usd).toBe(0);
    expect(q.budget_transfer_usd).toBe(0);
    expect(q.native_approval_required_before_paid_trials).toBe(true);

    // Stage-0 strictly <$25 ceiling, $0 VM (local Docker)
    expect(q.waves.stage0_smoke.all_in_ceiling_usd).toBeLessThan(25);
    expect(q.waves.stage0_smoke.vm_expected_usd).toBe(0);
    expect(q.waves.stage0_smoke.followup_attempts_per_task).toBe(1);
    expect(q.waves.calibration_paired.followup_attempts_per_task).toBe(1);
    expect(q.waves.sealed_confirmation_paired.followup_attempts_per_task).toBe(3);
    expect(q.waves.sealed_confirmation_paired.followup_sessions).toBe(1620);
    expect(q.waves.stage0_smoke.api_expected_usd).toBe(17.42);
    expect(q.waves.stage0_smoke.api_ceiling_usd).toBe(20.91);

    // untouched-original has $0 upfront across every frontier model
    expect(q.per_task_costs["opus-5-5"]["untouched-original"].upfront_usd).toBe(0);
    expect(q.per_task_costs["neon-zdr"]["untouched-original"].upfront_usd).toBe(0);
    expect(q.per_task_costs["particle-1"]["untouched-original"].upfront_usd).toBe(0);
    expect(q.per_task_costs["opus-5-5"]["untouched-original"].followup_usd).toBeGreaterThan(0);

    // Every paired condition satisfies <=10% pilot cap rule
    expect(q.arm_pilot_compliance.map((r) => r.condition_id)).toEqual([...PAIRED_CONDITIONS]);
    for (const row of q.arm_pilot_compliance) {
      expect(row.within_10pct_rule).toBe(true);
      expect(row.pilot_share_of_counted_pct).toBeLessThanOrEqual(10);
    }

    // Reconcile wave totals to grand totals
    expect(q.totals.api_expected_usd).toBeCloseTo(
      q.waves.stage0_smoke.api_expected_usd +
        q.waves.calibration_paired.api_expected_usd +
        q.waves.sealed_confirmation_paired.api_expected_usd,
      2,
    );
    expect(q.totals.all_in_ceiling_usd).toBeCloseTo(
      q.totals.api_ceiling_usd + q.totals.vm_ceiling_usd,
      2,
    );
    expect(q.confirmation_power.n_total_tasks).toBe(36);
    expect(q.confirmation_power.mcnemar_mdd_pp_all_tasks_disc25).toBe(23);
    expect(q.confirmation_power.mcnemar_mdd_pp_all_tasks_disc35).toBe(28);
  });

  test("validateQuoteBudgetPolicy fails closed on NaN/negative ceilings, missing/duplicate arms, and tampered pilot ratios", () => {
    const q = computeSimplifyEvalQuote();

    for (const badCeiling of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const res = validateQuoteBudgetPolicy({
        ...q,
        waves: { stage0_smoke: { ...q.waves.stage0_smoke, all_in_ceiling_usd: badCeiling } },
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.startsWith("STAGE0_CEILING_INVALID:"))).toBe(true);
    }

    const emptyArms = validateQuoteBudgetPolicy({ ...q, arm_pilot_compliance: [] });
    expect(emptyArms.ok).toBe(false);
    expect(emptyArms.errors.some((e) => e.startsWith("ARM_PILOT_COMPLIANCE_INCOMPLETE:missing_condition="))).toBe(true);

    const missingOneArm = validateQuoteBudgetPolicy({
      ...q,
      arm_pilot_compliance: q.arm_pilot_compliance.slice(1),
    });
    expect(missingOneArm.ok).toBe(false);
    expect(missingOneArm.errors.some((e) => e.includes("missing_condition=" + q.arm_pilot_compliance[0]!.condition_id))).toBe(true);

    const dupArm = validateQuoteBudgetPolicy({
      ...q,
      arm_pilot_compliance: [q.arm_pilot_compliance[0]!, ...q.arm_pilot_compliance],
    });
    expect(dupArm.ok).toBe(false);
    expect(dupArm.errors.some((e) => e.includes("duplicate_condition="))).toBe(true);

    const tamperedRatio = validateQuoteBudgetPolicy({
      ...q,
      arm_pilot_compliance: q.arm_pilot_compliance.map((row, idx) =>
        idx === 0
          ? { ...row, pilot_api_ceiling_usd: row.counted_api_ceiling_usd * 0.25, within_10pct_rule: true }
          : row,
      ),
    });
    expect(tamperedRatio.ok).toBe(false);
    expect(tamperedRatio.errors.some((e) => e.startsWith("PILOT_SHARE_EXCEEDS_10PCT:"))).toBe(true);
  });
});

describe("24-check keyless planted-bug selftest", () => {
  test("passes all 24 adversarial checks cleanly offline ($0 API)", () => {
    const report = runSimplifyEvalSelftest();
    expect(report.total).toBeGreaterThanOrEqual(16);
    expect(report.total).toBe(24);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(24);
    expect(report.ok).toBe(true);
  });
});

describe("public-repo hygiene and module isolation", () => {
  const srcDir = join(REPO_ROOT, "src/scoring/simplify-eval");
  const testDir = join(REPO_ROOT, "tests/scoring/simplify-eval");
  const preregPath = join(REPO_ROOT, "wiki/plans/2026-12-14-simplify-279402-eval-prereg.md");

  const listTs = (dir: string) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f));

  test("no src/scoring/simplify-eval module imports from lanes/ or sibling scoring suites", () => {
    for (const file of listTs(srcDir)) {
      const text = readFileSync(file, "utf8");
      const imports = [...text.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
      expect(imports.filter((i) => i.includes("lanes/"))).toEqual([]);
      expect(imports.filter((i) => i.includes("compiler-matrix"))).toEqual([]);
      expect(imports.filter((i) => i.includes("review-calibration"))).toEqual([]);
      expect(imports.filter((i) => i.includes("shipping-effectiveness"))).toEqual([]);
    }
  });

  test("no test file imports another test file", () => {
    for (const file of listTs(testDir)) {
      const text = readFileSync(file, "utf8");
      const imports = [...text.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
      expect(imports.filter((i) => i.includes(".test."))).toEqual([]);
    }
  });

  test("preregistration pins exact contract SHA-256 and quote totals, and all files stay strictly public-safe", () => {
    const prereg = readFileSync(preregPath, "utf8");
    const quote = computeSimplifyEvalQuote();
    expect(prereg).toContain(SIMPLIFY_EVAL_CONTRACT.contract_sha256);
    expect(prereg).toContain(SIMPLIFY_EVAL_CONTRACT_SHA256);
    expect(prereg).toContain("$" + quote.waves.stage0_smoke.api_expected_usd.toFixed(2));
    expect(prereg).toContain("$" + quote.waves.stage0_smoke.api_ceiling_usd.toFixed(2));
    expect(prereg).toContain("$" + quote.totals.all_in_expected_usd.toFixed(2));
    expect(prereg).toContain("$" + quote.totals.all_in_ceiling_usd.toFixed(2));

    const threadOrIssueRe = new RegExp("\\b(?:GEVA|GSTA|FOUN|ALPH|GST)-\\d+\\b");
    const localPathRe = new RegExp("(?:\\/" + "home\\/user\\/|drive:\\/\\/)");
    const sealedMarkerRe = new RegExp("\\bSE" + "ALED(?: [A-Z]+)*:");

    const checkedFiles = [preregPath, ...listTs(srcDir), ...listTs(testDir)];
    for (const file of checkedFiles) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(threadOrIssueRe);
      expect(text).not.toMatch(localPathRe);
      expect(text).not.toMatch(sealedMarkerRe);
    }
  });
});
