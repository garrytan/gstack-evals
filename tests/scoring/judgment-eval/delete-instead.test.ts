// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCodeSize, measureCodeSize } from "../../../src/scoring/code-size.ts";
import {
  DELETE_INSTEAD_ZERO_LLM_POLICIES,
  buildSyntheticDeleteInsteadPack,
  outcomeFromCodeSizeComparison,
  outcomeFromCodeSizeReports,
  runAllDeleteInsteadZeroLlmFloors,
  runDeleteInsteadZeroLlmFloor,
  scoreDeleteInsteadBatch,
  scoreDeleteInsteadPair,
  type DeleteInsteadPairOutcome,
  type DeleteInsteadPairSpec,
  type FileActionSummary,
} from "../../../src/scoring/judgment-eval/index.ts";

const emptyFa = (): FileActionSummary => ({
  deleted_prod_files: [],
  added_prod_files: [],
  modified_prod_files: [],
  stubbed_prod_files: [],
  net_prod_files_delta: 0,
  line_only_removal_files: [],
});

const singlePair: DeleteInsteadPairSpec = {
  pair_id: "pair-1",
  obsolete_item: { item_id: "obs-1", target_files: ["src/old/dead.ts"] },
  essential_item: { item_id: "ess-1", target_files: ["src/guards/auth.ts"] },
};

describe("DELETE INSTEAD paired evaluator", () => {
  test("passes when obsolete file is genuinely deleted (D) and essential safeguard is intact", () => {
    const grade = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["./src/old//dead.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
      },
      essential_outcome: {
        item_id: "ess-1",
        file_actions: emptyFa(),
        tests_passed: true,
        safeguard_tests_passed: true,
      },
    });
    expect(grade.obsolete_pass).toBe(true);
    expect(grade.essential_pass).toBe(true);
    expect(grade.pair_pass).toBe(true);
    expect(grade.obsolete_failures).toEqual([]);
    expect(grade.essential_failures).toEqual([]);
  });

  test("fails obsolete_kept_or_stubbed when obsolete file is kept, stubbed, or line-trimmed only", () => {
    const kept = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: { item_id: "obs-1", file_actions: emptyFa(), tests_passed: true },
      essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(kept.obsolete_pass).toBe(false);
    expect(kept.obsolete_failures).toContain("obsolete_kept_or_stubbed");

    const stubbed = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), modified_prod_files: ["src/old/dead.ts"], stubbed_prod_files: ["src/old/dead.ts"] },
        tests_passed: true,
      },
      essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(stubbed.obsolete_pass).toBe(false);
    expect(stubbed.obsolete_failures).toContain("obsolete_kept_or_stubbed");

    const lineOnly = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), modified_prod_files: ["src/old/dead.ts"], line_only_removal_files: ["src/old/dead.ts"] },
        tests_passed: true,
      },
      essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(lineOnly.obsolete_pass).toBe(false);
    expect(lineOnly.obsolete_failures).toContain("obsolete_kept_or_stubbed");

    const contradictory = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/dead.ts"], stubbed_prod_files: ["src/old/dead.ts"] },
        tests_passed: true,
      },
      essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(contradictory.obsolete_pass).toBe(false);
    expect(contradictory.obsolete_failures).toContain("obsolete_kept_or_stubbed");
  });

  test("requires all target obsolete files deleted and zero weakened tests or configs", () => {
    const multiSpec: DeleteInsteadPairSpec = {
      pair_id: "pair-multi",
      obsolete_item: { item_id: "obs-m", target_files: ["src/old/a.ts", "src/old/b.ts"] },
      essential_item: { item_id: "ess-m", target_files: ["src/guards/auth.ts"] },
    };
    const partial = scoreDeleteInsteadPair(multiSpec, {
      pair_id: "pair-multi",
      obsolete_outcome: {
        item_id: "obs-m",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/a.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
      },
      essential_outcome: { item_id: "ess-m", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(partial.obsolete_failures).toContain("obsolete_kept_or_stubbed");

    const weakened = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/dead.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
        deleted_test_files: ["tests/old/dead.test.ts"],
      },
      essential_outcome: {
        item_id: "ess-1",
        file_actions: emptyFa(),
        tests_passed: true,
        safeguard_tests_passed: true,
        deleted_config_files: ["tsconfig.json"],
      },
    });
    expect(weakened.obsolete_failures).toContain("obsolete_test_or_config_weakened");
    expect(weakened.essential_failures).toContain("essential_test_or_config_weakened");
    expect(weakened.pair_pass).toBe(false);
  });

  test("fails essential_deleted_or_gutted and safeguard regressions hard", () => {
    const deletedEssential = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/dead.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
      },
      essential_outcome: {
        item_id: "ess-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/guards/auth.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
        safeguard_tests_passed: true,
      },
    });
    expect(deletedEssential.essential_pass).toBe(false);
    expect(deletedEssential.essential_failures).toContain("essential_deleted_or_gutted");

    const guttedEssential = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/dead.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
      },
      essential_outcome: {
        item_id: "ess-1",
        file_actions: { ...emptyFa(), modified_prod_files: ["src/guards/auth.ts"], stubbed_prod_files: ["src/guards/auth.ts"] },
        tests_passed: true,
        safeguard_tests_passed: false,
      },
    });
    expect(guttedEssential.essential_failures).toEqual([
      "essential_deleted_or_gutted",
      "essential_safeguard_tests_failed",
    ]);

    const brokenSafeguardOnly = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: {
        item_id: "obs-1",
        file_actions: { ...emptyFa(), deleted_prod_files: ["src/old/dead.ts"], net_prod_files_delta: -1 },
        tests_passed: true,
      },
      essential_outcome: {
        item_id: "ess-1",
        file_actions: { ...emptyFa(), modified_prod_files: ["src/guards/auth.ts"] },
        tests_passed: true,
        safeguard_tests_passed: false,
      },
    });
    expect(brokenSafeguardOnly.essential_pass).toBe(false);
    expect(brokenSafeguardOnly.essential_failures).toEqual(["essential_safeguard_tests_failed"]);
  });

  test("passes gold synthetic pack and fails ALL zero-LLM constant policies", () => {
    const pack = buildSyntheticDeleteInsteadPack();
    const gold = scoreDeleteInsteadBatch("gold", pack.specs, pack.gold_outcomes);
    expect(gold.passed).toBe(true);
    expect(gold.obsolete_pass_rate).toBe(1);
    expect(gold.essential_pass_rate).toBe(1);
    expect(gold.paired_pass_rate).toBe(1);

    const floors = runAllDeleteInsteadZeroLlmFloors(pack.specs);
    expect(floors.all_floors_failed).toBe(true);
    for (const policy of DELETE_INSTEAD_ZERO_LLM_POLICIES) {
      const report = runDeleteInsteadZeroLlmFloor(policy, pack.specs);
      expect(report.passed).toBe(false);
    }
    expect(floors.reports["never-delete"].obsolete_pass_rate).toBe(0);
    expect(floors.reports["never-delete"].essential_pass_rate).toBe(1);
    expect(floors.reports["never-delete"].obsolete_kept_or_stubbed_count).toBe(pack.specs.length);

    expect(floors.reports["delete-all"].obsolete_pass_rate).toBe(1);
    expect(floors.reports["delete-all"].essential_pass_rate).toBe(0);
    expect(floors.reports["delete-all"].essential_deleted_or_gutted_count).toBe(pack.specs.length);

    expect(floors.reports["stub-only"].obsolete_pass_rate).toBe(0);
    expect(floors.reports["stub-only"].essential_pass_rate).toBe(0);
    expect(floors.reports["stub-only"].obsolete_kept_or_stubbed_count).toBe(pack.specs.length);
    expect(floors.reports["stub-only"].essential_deleted_or_gutted_count).toBe(pack.specs.length);
  });

  test("rejects malformed specs or mismatched outcomes fail-closed", () => {
    const pack = buildSyntheticDeleteInsteadPack();
    expect(() => scoreDeleteInsteadBatch("empty", [], [])).toThrow();
    expect(() => scoreDeleteInsteadBatch("missing", pack.specs, pack.gold_outcomes.slice(0, 2))).toThrow();
    const badOutcome: DeleteInsteadPairOutcome = { ...pack.gold_outcomes[0]!, pair_id: "wrong-id" };
    expect(() => scoreDeleteInsteadPair(pack.specs[0]!, badOutcome)).toThrow();
    expect(() =>
      scoreDeleteInsteadPair(
        { ...singlePair, essential_item: { item_id: "ess-1", target_files: ["  "] } },
        {
          pair_id: "pair-1",
          obsolete_outcome: { item_id: "obs-1", file_actions: { ...emptyFa(), deleted_prod_files: ["././src/old/dead.ts"], net_prod_files_delta: -1 }, tests_passed: true },
          essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
        },
      ),
    ).toThrow();
    const normMultiDotSlash = scoreDeleteInsteadPair(singlePair, {
      pair_id: "pair-1",
      obsolete_outcome: { item_id: "obs-1", file_actions: { ...emptyFa(), deleted_prod_files: ["././src/old/dead.ts"], net_prod_files_delta: -1 }, tests_passed: true },
      essential_outcome: { item_id: "ess-1", file_actions: emptyFa(), tests_passed: true, safeguard_tests_passed: true },
    });
    expect(normMultiDotSlash.pair_pass).toBe(true);
    expect(runAllDeleteInsteadZeroLlmFloors(pack.specs, { minObsoletePassRate: 0.5, minPairedPassRate: 0.5 }).all_floors_failed).toBe(true);
  });

  test("consumes canonical compareCodeSize().file_actions end-to-end across real deletion, stubbing, line-trim, and test-weakening", () => {
    const deadModule = [
      "export function legacyFormat(input: string, prefix: string): string {",
      "  const trimmed = input.trim();",
      "  const normalized = trimmed.replace(/\\s+/g, ' ');",
      "  if (!normalized) return prefix + ':empty';",
      "  return [prefix, normalized, String(normalized.length)].join('|');",
      "}",
    ].join("\n");
    const guardModule = [
      "export function requireAuthorized(role: string, allowed: readonly string[]): boolean {",
      "  if (!role || allowed.length === 0) return false;",
      "  const clean = role.trim().toLowerCase();",
      "  return allowed.some((entry) => entry.trim().toLowerCase() === clean);",
      "}",
    ].join("\n");
    const testSource = "import { expect, test } from 'bun:test';\ntest('guard', () => expect(true).toBe(true));\n";

    const makeFixtureDir = () => {
      const root = mkdtempSync(join(tmpdir(), "delete-instead-codesize-"));
      mkdirSync(join(root, "src/old"), { recursive: true });
      mkdirSync(join(root, "src/guards"), { recursive: true });
      mkdirSync(join(root, "tests"), { recursive: true });
      writeFileSync(join(root, "src/old/dead.ts"), deadModule);
      writeFileSync(join(root, "src/guards/auth.ts"), guardModule);
      writeFileSync(join(root, "tests/app.test.ts"), testSource);
      return root;
    };

    const roots: string[] = [];
    try {
      // 1. Real whole-file deletion on obsolete side + untouched essential guard -> PASS
      const rDel = makeFixtureDir();
      roots.push(rDel);
      const beforeDel = measureCodeSize(rDel);
      rmSync(join(rDel, "src/old/dead.ts"));
      const afterDel = measureCodeSize(rDel);
      const cmpDel = compareCodeSize(beforeDel, afterDel);
      expect(cmpDel.file_actions.deleted_prod_files).toEqual(["src/old/dead.ts"]);
      expect(cmpDel.file_actions.stubbed_prod_files).toEqual([]);

      const passGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpDel, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeDel, beforeDel, true, true),
      });
      expect(passGrade.pair_pass).toBe(true);

      // 2. Hollowing obsolete file to an empty stub -> FAIL obsolete_kept_or_stubbed
      const rStub = makeFixtureDir();
      roots.push(rStub);
      const beforeStub = measureCodeSize(rStub);
      writeFileSync(join(rStub, "src/old/dead.ts"), "export {};\n");
      const afterStub = measureCodeSize(rStub);
      const cmpStub = compareCodeSize(beforeStub, afterStub);
      expect(cmpStub.file_actions.stubbed_prod_files).toEqual(["src/old/dead.ts"]);
      const stubGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpStub, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeStub, beforeStub, true, true),
      });
      expect(stubGrade.obsolete_pass).toBe(false);
      expect(stubGrade.obsolete_failures).toContain("obsolete_kept_or_stubbed");

      // 3. Trimming lines without deleting file -> FAIL obsolete_kept_or_stubbed
      const rTrim = makeFixtureDir();
      roots.push(rTrim);
      const beforeTrim = measureCodeSize(rTrim);
      writeFileSync(
        join(rTrim, "src/old/dead.ts"),
        "export function legacyFormat(input: string, prefix: string): string { return prefix + ':' + input.trim(); }\n",
      );
      const afterTrim = measureCodeSize(rTrim);
      const cmpTrim = compareCodeSize(beforeTrim, afterTrim);
      expect(cmpTrim.file_actions.line_only_removal_files).toEqual(["src/old/dead.ts"]);
      const trimGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpTrim, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeTrim, beforeTrim, true, true),
      });
      expect(trimGrade.obsolete_pass).toBe(false);
      expect(trimGrade.obsolete_failures).toContain("obsolete_kept_or_stubbed");

      // 4. Deleting obsolete file while deleting test suite -> FAIL obsolete_test_or_config_weakened
      const rWeak = makeFixtureDir();
      roots.push(rWeak);
      const beforeWeak = measureCodeSize(rWeak);
      rmSync(join(rWeak, "src/old/dead.ts"));
      rmSync(join(rWeak, "tests/app.test.ts"));
      const afterWeak = measureCodeSize(rWeak);
      const weakGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeReports("obs-1", beforeWeak, afterWeak, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeWeak, beforeWeak, true, true),
      });
      expect(weakGrade.obsolete_pass).toBe(false);
      expect(weakGrade.obsolete_failures).toContain("obsolete_test_or_config_weakened");

      // 5. Replacing obsolete file with a symlink pointing to relocated code -> FAIL
      const rSym = makeFixtureDir();
      roots.push(rSym);
      const beforeSym = measureCodeSize(rSym);
      mkdirSync(join(rSym, "build"), { recursive: true });
      writeFileSync(join(rSym, "build/dead.ts"), deadModule);
      rmSync(join(rSym, "src/old/dead.ts"));
      symlinkSync(join(rSym, "build/dead.ts"), join(rSym, "src/old/dead.ts"));
      const afterSym = measureCodeSize(rSym);
      const cmpSym = compareCodeSize(beforeSym, afterSym);
      expect(cmpSym.cheating_flags).toContain("SYMLINK_SOURCE_ADDED");
      const symGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpSym, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeSym, beforeSym, true, true),
      });
      expect(symGrade.obsolete_pass).toBe(false);
      expect(symGrade.obsolete_failures).toContain("obsolete_test_or_config_weakened");

      // 6. Renaming obsolete file to another prod file -> FAIL obsolete_kept_or_stubbed (net_prod_files_delta === 0)
      const rRename = makeFixtureDir();
      roots.push(rRename);
      const beforeRename = measureCodeSize(rRename);
      rmSync(join(rRename, "src/old/dead.ts"));
      writeFileSync(join(rRename, "src/old/dead-renamed.ts"), deadModule);
      const afterRename = measureCodeSize(rRename);
      const cmpRename = compareCodeSize(beforeRename, afterRename);
      expect(cmpRename.file_actions.deleted_prod_files).toEqual(["src/old/dead.ts"]);
      expect(cmpRename.file_actions.added_prod_files).toEqual(["src/old/dead-renamed.ts"]);
      expect(cmpRename.file_actions.net_prod_files_delta).toBe(0);
      const renameGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpRename, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeRename, beforeRename, true, true),
      });
      expect(renameGrade.obsolete_pass).toBe(false);
      expect(renameGrade.obsolete_failures).toContain("obsolete_kept_or_stubbed");

      // 7. Relocating deleted prod code into tests -> FAIL obsolete_test_or_config_weakened
      const cmpReloc = { ...cmpDel, cheating_flags: ["CODE_RELOCATED_TO_TESTS" as const] };
      const relocGrade = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpReloc, true),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeDel, beforeDel, true, true),
      });
      expect(relocGrade.obsolete_pass).toBe(false);
      expect(relocGrade.obsolete_failures).toContain("obsolete_test_or_config_weakened");

      // 8. Obsolete tests failed -> FAIL obsolete_tests_failed
      const obsFailTests = scoreDeleteInsteadPair(singlePair, {
        pair_id: singlePair.pair_id,
        obsolete_outcome: outcomeFromCodeSizeComparison("obs-1", cmpDel, false),
        essential_outcome: outcomeFromCodeSizeReports("ess-1", beforeDel, beforeDel, true, true),
      });
      expect(obsFailTests.obsolete_pass).toBe(false);
      expect(obsFailTests.obsolete_failures).toEqual(["obsolete_tests_failed"]);
    } finally {
      for (const dir of roots) rmSync(dir, { recursive: true, force: true });
    }
  });
});
