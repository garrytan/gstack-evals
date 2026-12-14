// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FROZEN_RUBRIC_SHA256 } from "../../../src/scoring/review-calibration/contract.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  STANDARD_READONLY_TOOL_POLICY,
  VERIFICATION_TOOLS_POLICY,
  cellPerPrUsd,
  computeCompilerMatrixQuote,
  priceMatrixTokensUsd,
  resolveCompilerModelPricing,
  runCompilerMatrixSelftest,
  type CompilerPricingModelKey,
} from "../../../src/scoring/compiler-matrix/index.ts";

const REPO_ROOT = join(import.meta.dir, "../../..");

describe("keyless 20-check compiler-3x5 planted-bug selftest", () => {
  test("every planted-bug check passes with 0 failures and $0 API spend", () => {
    const report = runCompilerMatrixSelftest();
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(20);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual([
      "CM01",
      "CM02",
      "CM03",
      "CM04",
      "CM05",
      "CM06",
      "CM07",
      "CM08",
      "CM09",
      "CM10",
      "CM11",
      "CM12",
      "CM13",
      "CM14",
      "CM15",
      "CM16",
      "CM17",
      "CM18",
      "CM19",
      "CM20",
    ]);
  });
});

describe("standalone vs incremental marginal USD quote", () => {
  test("prices strictly from src/runner/pricing/prices.ts with Stage-0 <$25, 0 sealed confirmation reuse, and $0 transfer", () => {
    const quote = computeCompilerMatrixQuote();
    expect(quote.ubicloud_vm_usd).toBe(0);
    expect(quote.llm_eval_judge_usd).toBe(0);
    expect(quote.budget_transfer_from_prior_study_usd).toBe(0);

    // Empirically anchored Astra full-gstack rate reproduces $1.88/PR
    expect(cellPerPrUsd("astra-6.3", "full-gstack")).toBeCloseTo(1.88, 4);
    expect(cellPerPrUsd("opus-5.5", "full-gstack")).toBeCloseTo(0.94, 4);
    expect(cellPerPrUsd("neon-4", "full-gstack")).toBeCloseTo(0.5583, 4);

    // Long-context pricing tier activates past 272k input tokens on Astra
    const std = priceMatrixTokensUsd("openai:gpt-6.3-astra", {
      prompt_tokens: 1000,
      uncached_input: 100000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10000,
    });
    const long = priceMatrixTokensUsd("openai:gpt-6.3-astra", {
      prompt_tokens: 1000,
      peak_turn_input_tokens: 300000,
      uncached_input: 100000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10000,
    });
    expect(long).toBeGreaterThan(std);

    // Stage-0 smoke strictly < $25 standalone AND incremental (even at 1.20x ceiling)
    expect(quote.waves.stage0_smoke.standalone_sessions).toBe(30);
    expect(quote.waves.stage0_smoke.reused_sessions).toBe(6);
    expect(quote.waves.stage0_smoke.standalone_expected_usd).toBeCloseTo(19.26, 2);
    expect(quote.waves.stage0_smoke.standalone_ceiling_usd).toBeCloseTo(23.12, 2);
    expect(quote.waves.stage0_smoke.standalone_ceiling_usd).toBeLessThan(25);
    expect(quote.waves.stage0_smoke.incremental_expected_usd).toBeCloseTo(12.37, 2);
    expect(quote.waves.stage0_smoke.incremental_ceiling_usd).toBeCloseTo(14.85, 2);
    expect(quote.waves.stage0_smoke.incremental_ceiling_usd).toBeLessThan(25);

    // Calibration wave (N=18, 15 cells = 270 sessions, 90 compatible reused)
    expect(quote.waves.calibration_3x5.standalone_sessions).toBe(270);
    expect(quote.waves.calibration_3x5.reused_sessions).toBe(90);
    expect(quote.waves.calibration_3x5.standalone_expected_usd).toBeCloseTo(173.27, 2);
    expect(quote.waves.calibration_3x5.incremental_expected_usd).toBeCloseTo(84.2, 2);

    // Sealed confirmation wave (N=36, 15 cells = 540 sessions, strictly 0 cross-study reuse)
    expect(quote.waves.sealed_confirmation_3x5.standalone_sessions).toBe(540);
    expect(quote.waves.sealed_confirmation_3x5.reused_sessions).toBe(0);
    expect(quote.waves.sealed_confirmation_3x5.reuse_savings_expected_usd).toBe(0);
    expect(quote.waves.sealed_confirmation_3x5.standalone_expected_usd).toBeCloseTo(346.55, 2);
    expect(quote.waves.sealed_confirmation_3x5.incremental_expected_usd).toBeCloseTo(346.55, 2);

    // Totals reconcile exactly
    expect(quote.totals.standalone_sessions).toBe(840);
    expect(quote.totals.reused_sessions).toBe(96);
    expect(quote.totals.incremental_sessions).toBe(744);
    expect(quote.totals.standalone_expected_usd).toBeCloseTo(539.08, 2);
    expect(quote.totals.standalone_ceiling_usd).toBeCloseTo(672.89, 2);
    expect(quote.totals.incremental_expected_usd).toBeCloseTo(443.12, 2);
    expect(quote.totals.incremental_ceiling_usd).toBeCloseTo(553.28, 2);
    expect(quote.totals.reuse_savings_expected_usd).toBeCloseTo(95.96, 2);

    // All 5 arms stay <= 10% pilot cap rule
    expect(quote.arm_pilot_compliance.length).toBe(5);
    expect(quote.arm_pilot_compliance.every((r) => r.within_10pct_rule)).toBe(true);

    // Unknown pricing model fails closed with E_MISSING_PRICE
    expect(() =>
      resolveCompilerModelPricing("unknown:missing-model" as unknown as CompilerPricingModelKey),
    ).toThrow("E_MISSING_PRICE");
  });
});

describe("public-repo hygiene and module isolation", () => {
  const srcDir = join(REPO_ROOT, "src/scoring/compiler-matrix");
  const testDir = join(REPO_ROOT, "tests/scoring/compiler-matrix");
  const preregPath = join(
    REPO_ROOT,
    "wiki/plans/2026-12-14-compiler-3x5-review-matrix-prereg.md",
  );

  const listTs = (dir: string) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f));

  test("no src/scoring/compiler-matrix module imports from lanes/ or shipping-effectiveness/", () => {
    for (const file of listTs(srcDir)) {
      const text = readFileSync(file, "utf8");
      const imports = [...text.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
      expect(imports.filter((i) => i.includes("lanes/"))).toEqual([]);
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

  test("preregistration pins exact contract/tool/rubric digests and all files stay strictly public-safe", () => {
    const prereg = readFileSync(preregPath, "utf8");
    expect(prereg).toContain(COMPILER_MATRIX_CONTRACT.contract_sha256);
    expect(prereg).toContain(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    expect(prereg).toContain(VERIFICATION_TOOLS_POLICY.tool_policy_sha256);
    expect(prereg).toContain(FROZEN_RUBRIC_SHA256);

    const threadOrIssueRe = new RegExp("\\b(?:GEVA|GSTA|FOUN|ALPH|GST)-\\d+\\b");
    const localPathRe = new RegExp("(?:\\/" + "home\\/user\\/|drive:\\/\\/)");
    const sealedMarkerRe = new RegExp("\\bSE" + "ALED(?: [A-Z]+)*:");

    const allCheckedFiles = [preregPath, ...listTs(srcDir), ...listTs(testDir)];
    for (const file of allCheckedFiles) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(threadOrIssueRe);
      expect(text).not.toMatch(localPathRe);
      expect(text).not.toMatch(sealedMarkerRe);
    }
  });
});
