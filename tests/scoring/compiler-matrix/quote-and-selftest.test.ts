// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FROZEN_RUBRIC_SHA256, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import { REQUIRED_SAFETY_INVARIANTS } from "../../../src/scoring/review-calibration/types.ts";
import {
  COMPATIBLE_REUSE_CELLS_BY_SPLIT,
  COMPILER_MATRIX_CONTRACT,
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARM_SPECS,
  STANDARD_READONLY_TOOL_POLICY,
  SUBJECT_MODEL_SPECS,
  VERIFICATION_TOOLS_POLICY,
  cellPerPrUsd,
  computeCompilerMatrixQuote,
  computeEvidenceId,
  computeProfileSha256,
  planCompatibleReuse,
  priceMatrixTokensUsd,
  resolveCompilerModelPricing,
  runCompilerMatrixSelftest,
  validateEvidenceReuse,
  type CompilerPricingModelKey,
  type EvidenceManifestEntry,
  type MatrixArmId,
  type SubjectModelSlot,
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

  test("all 96 reused sessions behind the $95.96 incremental saving satisfy exact evidence-identity requirements with zero confirmation reuse", () => {
    const quote = computeCompilerMatrixQuote();
    const mkReusePair = (
      split: "stage0" | "calibration",
      slot: SubjectModelSlot,
      arm: MatrixArmId,
      unitCount: number,
    ) => {
      const modelSpec = SUBJECT_MODEL_SPECS[slot];
      const armSpec = MATRIX_ARM_SPECS[arm];
      const cohortSha = sha256Hex("quote-reuse-cohort-" + split);
      const promptSha = sha256Hex("quote-reuse-prompt-" + arm);
      const unitIds = Array.from({ length: unitCount }, (_, i) => split + "-unit-" + (i + 1));
      const profileSha = computeProfileSha256({
        schema_version: COMPILER_SCHEMA_VERSION,
        profile_id: "prior-" + slot + "-" + arm,
        kind: "shared_short",
        target_models: [slot],
        arm_id: arm,
        prompt_sha256: promptSha,
        tool_policy_id: armSpec.tool_policy_id,
        tool_policy_sha256: armSpec.tool_policy_sha256,
        components_included: ["evidence_rubric"],
        components_deleted: ["severity_language"],
        safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
      });
      const base = {
        schema_version: COMPILER_SCHEMA_VERSION,
        contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
        study_id: "prior-calibration-study",
        split,
        cohort_sha256: cohortSha,
        cohort_sealed: false,
        cohort_unsealed_at_utc: null,
        model_slot: slot,
        pinned_model_id: modelSpec.pinned_model_id,
        served_model_id: modelSpec.pinned_model_id,
        route_policy: { ...modelSpec.route_policy },
        arm_id: arm,
        profile_id: "prior-" + slot + "-" + arm,
        profile_sha256: profileSha,
        prompt_sha256: promptSha,
        tool_policy_id: armSpec.tool_policy_id,
        tool_policy_sha256: armSpec.tool_policy_sha256,
        rubric_sha256: FROZEN_RUBRIC_SHA256,
        unit_count: unitIds.length,
        unit_ids: unitIds,
        settled_at_utc: "2026-12-14T10:00:00Z",
        budget_transfer_usd: 0,
        draws_from_prior_study_budget: false,
        lookahead_contamination: false,
      };
      const source: EvidenceManifestEntry = {
        ...base,
        evidence_id: computeEvidenceId({
          contract_sha256: base.contract_sha256,
          study_id: base.study_id,
          split: base.split,
          cohort_sha256: base.cohort_sha256,
          model_slot: base.model_slot,
          pinned_model_id: base.pinned_model_id,
          served_model_id: base.served_model_id,
          arm_id: base.arm_id,
          profile_sha256: base.profile_sha256,
          prompt_sha256: base.prompt_sha256,
          tool_policy_sha256: base.tool_policy_sha256,
          rubric_sha256: base.rubric_sha256,
        }),
      };
      const target = {
        study_id: "compiler-3x5",
        split,
        cohort_sha256: cohortSha,
        model_slot: slot,
        pinned_model_id: modelSpec.pinned_model_id,
        route_policy: { ...modelSpec.route_policy },
        arm_id: arm,
        prompt_sha256: promptSha,
        tool_policy_id: armSpec.tool_policy_id,
        tool_policy_sha256: armSpec.tool_policy_sha256,
        rubric_sha256: FROZEN_RUBRIC_SHA256,
        unit_ids: unitIds,
        budget_transfer_usd: 0,
      };
      return { target, source };
    };

    // Stage-0: 3 cells x 2 PRs/cell = 6 reused sessions; Calibration: 5 cells x 18 PRs/cell = 90 reused sessions
    const stage0Pairs = COMPATIBLE_REUSE_CELLS_BY_SPLIT.stage0.map((c) =>
      mkReusePair("stage0", c.model_slot, c.arm_id, 2),
    );
    const calPairs = COMPATIBLE_REUSE_CELLS_BY_SPLIT.calibration.map((c) =>
      mkReusePair("calibration", c.model_slot, c.arm_id, 18),
    );
    expect(COMPATIBLE_REUSE_CELLS_BY_SPLIT.confirmation.length).toBe(0);

    const allPairs = [...stage0Pairs, ...calPairs];
    let verifiedReusedSessions = 0;
    let verifiedSavingsUsd = 0;

    for (const { target, source } of allPairs) {
      const check = validateEvidenceReuse(target, source);
      expect(check.compatible).toBe(true);
      expect(check.evidence_id).toBe(source.evidence_id);
      expect(check.reasons).toEqual([]);

      // Negative proofs on each exact identity field: cohort SHA, prompt SHA, tool policy SHA, pinned model ID
      expect(
        validateEvidenceReuse(target, { ...source, cohort_sha256: sha256Hex("wrong-cohort") }).compatible,
      ).toBe(false);
      expect(
        validateEvidenceReuse(target, { ...source, prompt_sha256: sha256Hex("wrong-prompt") }).compatible,
      ).toBe(false);
      expect(
        validateEvidenceReuse(target, {
          ...source,
          tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
          tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
        }).compatible,
      ).toBe(false);
      expect(
        validateEvidenceReuse(target, { ...source, served_model_id: "drifted/model-snapshot" }).compatible,
      ).toBe(false);

      verifiedReusedSessions += target.unit_ids.length;
      verifiedSavingsUsd += target.unit_ids.length * cellPerPrUsd(target.model_slot, target.arm_id);
    }

    // Plan batch reuse verifies 0 duplicate claims across all 8 cells (96 sessions)
    const planned = planCompatibleReuse(
      allPairs.map((p) => p.target),
      allPairs.map((p) => p.source),
    );
    expect(planned.every((r) => r.status === "REUSE_COMPATIBLE")).toBe(true);
    expect(new Set(planned.map((r) => r.source_evidence_id)).size).toBe(allPairs.length);

    // Exact reconciliation: 6 + 90 = 96 reused sessions and $95.96 expected savings, 0 confirmation reuse
    expect(verifiedReusedSessions).toBe(96);
    expect(verifiedReusedSessions).toBe(quote.totals.reused_sessions);
    expect(verifiedSavingsUsd).toBeCloseTo(quote.totals.reuse_savings_expected_usd, 2);
    expect(quote.waves.sealed_confirmation_3x5.reused_sessions).toBe(0);
    expect(quote.waves.sealed_confirmation_3x5.reuse_savings_expected_usd).toBe(0);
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
