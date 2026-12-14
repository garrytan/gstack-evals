// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARM_TOKEN_PROFILES,
  CANDIDATE_INTERFACE_CONTRACT,
  CANDIDATE_PROMPT_MANIFEST_PIN,
  FROZEN_RUBRIC_SHA256,
  armPerUnitUsd,
  computeMarginalUsdQuote,
  priceTokensUsd,
  runCalibrationSelftest,
} from "../../../src/scoring/review-calibration/index.ts";

const REPO_ROOT = join(import.meta.dir, "../../..");

describe("keyless 20-check planted-bug selftest", () => {
  test("every planted-bug check passes with 0 failures and $0 API spend", () => {
    const report = runCalibrationSelftest();
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(20);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual([
      "ST01",
      "ST02",
      "ST03",
      "ST04",
      "ST05",
      "ST06",
      "ST07",
      "ST08",
      "ST09",
      "ST10",
      "ST11",
      "ST12",
      "ST13",
      "ST14",
      "ST15",
      "ST16",
      "ST17",
      "ST18",
      "ST19",
      "ST20",
    ]);
  });
});

describe("exact observational marginal USD quote", () => {
  test("prices strictly from src/runner/pricing/prices.ts weighted by manifest 8446b70b56be with Stage-0 <$25 and discovery-reuse savings", () => {
    const quote = computeMarginalUsdQuote();
    expect(quote.ubicloud_vm_usd).toBe(0);
    expect(quote.llm_eval_judge_usd).toBe(0);
    expect(quote.candidate_manifest_pin).toEqual(CANDIDATE_PROMPT_MANIFEST_PIN);

    // Empirical calibration check: Astra current-full reproduces $1.88/PR
    expect(armPerUnitUsd(ARM_TOKEN_PROFILES["current-full"]!)).toBeCloseTo(1.88, 4);
    expect(ARM_TOKEN_PROFILES["v4-single-pass-calibrated"]!.tokens.prompt_tokens).toBe(2399);

    // Long-context tier pricing branch activates when peak_turn_input_tokens > 272000 on Astra
    const stdCost = priceTokensUsd("openai:gpt-6.3-astra", {
      uncached_input: 100000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10000,
    });
    const longCost = priceTokensUsd("openai:gpt-6.3-astra", {
      peak_turn_input_tokens: 300000,
      uncached_input: 100000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10000,
    });
    expect(longCost).toBeGreaterThan(stdCost);

    // Stage-0 smoke strictly < $25 even with 1.2x contingency ceiling
    expect(quote.waves.stage0_smoke.prs).toBe(3);
    expect(quote.waves.stage0_smoke.strata).toEqual({ clean_pr: 1, large_diff: 1, serious_defect: 1 });
    expect(quote.waves.stage0_smoke.expected_usd).toBeCloseTo(20.32, 2);
    expect(quote.waves.stage0_smoke.ceiling_usd).toBeCloseTo(24.39, 2);
    expect(quote.waves.stage0_smoke.ceiling_usd).toBeLessThan(25);
    expect(quote.waves.stage0_smoke.discovery_reuse_savings_usd).toBeCloseTo(5.56, 2);

    // Disjoint calibration ablation wave (N=18, includes v4-single-pass-calibrated)
    expect(quote.waves.calibration_ablation.prs).toBe(18);
    expect(quote.waves.calibration_ablation.items.some((i) => i.id === "v4-single-pass-calibrated")).toBe(true);
    expect(quote.waves.calibration_ablation.expected_usd).toBeCloseTo(268.91, 2);
    expect(quote.waves.calibration_ablation.discovery_reuse_savings_usd).toBeCloseTo(33.34, 2);

    // Fresh unseen confirmation wave (N=36)
    expect(quote.waves.unseen_confirmation.prs).toBe(36);
    expect(quote.waves.unseen_confirmation.strata).toEqual({
      clean_pr: 12,
      large_diff: 12,
      serious_defect: 12,
    });
    expect(quote.waves.unseen_confirmation.expected_usd).toBeCloseTo(302.93, 2);
    expect(quote.waves.unseen_confirmation.discovery_reuse_savings_usd).toBeCloseTo(66.67, 2);

    // Totals match exact wave sums
    const expectedSum =
      Math.round(
        (quote.waves.stage0_smoke.expected_usd +
          quote.waves.calibration_ablation.expected_usd +
          quote.waves.unseen_confirmation.expected_usd) *
          100,
      ) / 100;
    expect(quote.totals.expected_usd).toBe(expectedSum);
    expect(quote.totals.expected_usd).toBeCloseTo(592.16, 2);
    expect(quote.totals.ceiling_usd).toBeCloseTo(739.19, 2);
    expect(quote.totals.discovery_reuse_savings_usd).toBeCloseTo(105.57, 2);
    expect(quote.totals.without_discovery_reuse_usd).toBeCloseTo(
      quote.totals.expected_usd + quote.totals.discovery_reuse_savings_usd,
      2,
    );
  });
});

describe("public-repo hygiene and module isolation", () => {
  const srcDir = join(REPO_ROOT, "src/scoring/review-calibration");
  const testDir = join(REPO_ROOT, "tests/scoring/review-calibration");
  const preregPath = join(
    REPO_ROOT,
    "wiki/plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md",
  );

  const listTs = (dir: string) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f));

  test("no src/scoring/review-calibration module imports from lanes/ or shipping-effectiveness/", () => {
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

  test("preregistration pins exact contract and rubric SHA-256 and stays strictly public-safe", () => {
    const prereg = readFileSync(preregPath, "utf8");
    expect(prereg).toContain(CANDIDATE_INTERFACE_CONTRACT.contract_sha256);
    expect(prereg).toContain(FROZEN_RUBRIC_SHA256);

    const threadOrIssueRe = new RegExp("\\b(?:GEVA|GSTA|FOUN|ALPH|GST)-\\d+\\b");
    const localPathRe = new RegExp("(?:\\/" + "home\\/user\\/|drive:\\/\\/)");
    const sealedMarkerRe = new RegExp("\\bSE" + "ALED(?: [A-Z]+)*:");

    const allCheckedFiles = [preregPath, ...listTs(srcDir)];
    for (const file of allCheckedFiles) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(threadOrIssueRe);
      expect(text).not.toMatch(localPathRe);
      expect(text).not.toMatch(sealedMarkerRe);
    }
  });
});
