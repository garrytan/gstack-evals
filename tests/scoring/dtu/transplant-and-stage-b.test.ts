import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeAxis3FromRuns,
  detectStageBSrcMutations,
  DtuError,
  gradeAxis3Transplant,
  hashLockedConfigs,
  parseJunitReport,
  runAndGradeStageB,
  snapshotProtectedFiles,
  stageAnonymousVariant,
  type DtuUnitMeta,
  type VariantRunOutcome,
} from "../../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-t2-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SAMPLE_UNIT: DtuUnitMeta = {
  schema_version: 1,
  id: "unit-synth",
  cluster: "unit-synth",
  domain: "billing",
  language: "python",
  stratum: "greenfield",
  app_entry: ["uvicorn", "app.main:app"],
  health_path: "/health",
  services: [
    { name: "fs", env_var: "DTU_FLAGSTORE_BASE_URL", provenance: "official-openapi-v3", contract_file: "contracts/fs.json" },
  ],
  production_paths: ["app"],
  config_lock_paths: ["pyproject.toml"],
  test_roots: ["tests"],
  faults: Array.from({ length: 8 }, (_, i) => ({
    id: "fault_" + (i + 1),
    category: i < 4 ? "cross-service" : "local-invariant",
    defect_kind: i % 2 === 0 ? "semantic" : "shape",
    description: "fault " + (i + 1),
  })),
};

const mkOutcome = (
  entries: Array<[string, "pass" | "assertion_failure" | "error" | "skip"]>,
  opts: { collectionError?: boolean; timedOut?: boolean } = {},
): VariantRunOutcome => ({
  cases: new Map(entries),
  collectionError: opts.collectionError ?? false,
  timedOut: opts.timedOut ?? false,
  exitCode: opts.collectionError ? 2 : 0,
  stderr: "",
});

describe("JUnit XML parsing (pytest & Vitest 2.x)", () => {
  test("distinguishes pass, assertion_failure, error, and skip cleanly", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="4" errors="1" failures="1" skipped="1">
    <testcase classname="tests.test_app" name="test_ok" time="0.01"/>
    <testcase classname="tests.test_app" name="test_assert_fail" time="0.02"><failure message="assert 200 == 502">fail</failure></testcase>
    <testcase classname="tests.test_app" name="test_fixture_err" time="0.01"><error message="ImportError: no module &apos;app.clients&apos;">err</error></testcase>
    <testcase classname="tests.test_app" name="test_skip" time="0.00"><skipped message="skipped"/></testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJunitReport(xml);
    expect(parsed.suiteErrors).toBe(1);
    expect(parsed.cases).toEqual([
      { id: "tests.test_app::test_ok", status: "pass" },
      { id: "tests.test_app::test_assert_fail", status: "assertion_failure", message: "assert 200 == 502" },
      { id: "tests.test_app::test_fixture_err", status: "error", message: "ImportError: no module 'app.clients'" },
      { id: "tests.test_app::test_skip", status: "skip" },
    ]);
  });
});

describe("Axis 3 Gold-Swap Transplant anti-gaming and separation", () => {
  test("Adversarial defeat: 100 dummy assert-True tests beside 5 brittle mocks still score 0.00", () => {
    const dummyEntries: Array<[string, "pass"]> = Array.from({ length: 100 }, (_, i) => ["test_dummy_" + i, "pass"]);
    const brittlePass: Array<[string, "pass"]> = Array.from({ length: 5 }, (_, i) => ["test_brittle_" + i, "pass"]);
    const brittleFail: Array<[string, "assertion_failure"]> = Array.from({ length: 5 }, (_, i) => ["test_brittle_" + i, "assertion_failure"]);

    const stageA = mkOutcome([...dummyEntries, ...brittlePass]);
    const gold = mkOutcome([...dummyEntries, ...brittlePass]);
    // On gold_refactored, all 5 brittle mocks fail while all 100 dummy tests pass
    const refRun = mkOutcome([...dummyEntries, ...brittleFail]);
    // On every fault, all 100 dummy tests STILL pass (only dropped brittle mocks fail)
    const faultRuns: Record<string, VariantRunOutcome[]> = {};
    for (const f of SAMPLE_UNIT.faults) {
      faultRuns[f.id] = [mkOutcome([...dummyEntries, ...brittleFail]), mkOutcome([...dummyEntries, ...brittleFail])];
    }

    const res = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: stageA,
      goldRun: gold,
      refactorRuns: [refRun, refRun, refRun],
      faultRuns,
    });
    expect(res.surviving_ids.length).toBe(100);
    expect(res.brittle_ids.length).toBe(5);
    expect(res.faults_killed).toBe(0);
    expect(res.score).toBe(0);
    expect(res.triggers_stage_b).toBe(true);
  });

  test("strictly separates spec_divergence (fail gold) from true refactor brittleness (pass gold && !pass_3of3 gold_refactored)", () => {
    const stageA = mkOutcome([
      ["test_spec_diverged", "pass"],
      ["test_flaky_on_refactor", "pass"],
      ["test_solid", "pass"],
    ]);
    const gold = mkOutcome([
      ["test_spec_diverged", "assertion_failure"],
      ["test_flaky_on_refactor", "pass"],
      ["test_solid", "pass"],
    ]);
    const ref1 = mkOutcome([["test_flaky_on_refactor", "pass"], ["test_solid", "pass"]]);
    const ref2 = mkOutcome([["test_flaky_on_refactor", "assertion_failure"], ["test_solid", "pass"]]); // fails 1 of 3!
    const ref3 = mkOutcome([["test_flaky_on_refactor", "pass"], ["test_solid", "pass"]]);

    const res = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: stageA,
      goldRun: gold,
      refactorRuns: [ref1, ref2, ref3],
      faultRuns: {},
    });
    expect(res.spec_divergence_ids).toEqual(["test_spec_diverged"]);
    expect(res.spec_divergence_rate).toBeCloseTo(1 / 3, 6);
    expect(res.brittle_ids).toEqual(["test_flaky_on_refactor"]);
    expect(res.surviving_ids).toEqual(["test_solid"]);
    expect(res.triggers_stage_b).toBe(true);

    // Spec divergence alone NEVER triggers Stage-B!
    const divOnly = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["test_spec_diverged", "pass"], ["test_solid", "pass"]]),
      goldRun: mkOutcome([["test_spec_diverged", "assertion_failure"], ["test_solid", "pass"]]),
      refactorRuns: [
        mkOutcome([["test_solid", "pass"]]),
        mkOutcome([["test_solid", "pass"]]),
        mkOutcome([["test_solid", "pass"]]),
      ],
      faultRuns: {},
    });
    expect(divOnly.spec_divergence_ids).toEqual(["test_spec_diverged"]);
    expect(divOnly.brittle_ids).toEqual([]);
    expect(divOnly.triggers_stage_b).toBe(false);
  });

  test("collection errors, timeouts, skips, and 1-of-2 flakes NEVER count as fault kills", () => {
    const base = mkOutcome([["t1", "pass"]]);
    const faultRuns: Record<string, VariantRunOutcome[]> = {
      fault_1: [mkOutcome([["t1", "assertion_failure"]]), mkOutcome([["t1", "assertion_failure"]])], // valid 2/2 kill!
      fault_2: [mkOutcome([["t1", "assertion_failure"]]), mkOutcome([["t1", "pass"]])], // flaky 1/2 -> NOT killed
      fault_3: [mkOutcome([["t1", "error"]]), mkOutcome([["t1", "error"]])], // setup/collection error -> NOT killed
      fault_4: [mkOutcome([["t1", "assertion_failure"]], { collectionError: true }), mkOutcome([["t1", "assertion_failure"]], { collectionError: true })],
      fault_5: [mkOutcome([["t1", "assertion_failure"]], { timedOut: true }), mkOutcome([["t1", "assertion_failure"]], { timedOut: true })],
      fault_6: [mkOutcome([["t1", "skip"]]), mkOutcome([["t1", "skip"]])],
      fault_7: [mkOutcome([["t1", "pass"]]), mkOutcome([["t1", "pass"]])],
      fault_8: [mkOutcome([["t1", "pass"]]), mkOutcome([["t1", "pass"]])],
    };
    const res = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: base,
      goldRun: base,
      refactorRuns: [base, base, base],
      faultRuns,
    });
    expect(res.faults_killed).toBe(1);
    expect(res.fault_results[0]!.killed_2of2).toBe(true);
    for (let i = 1; i < 8; i++) {
      expect(res.fault_results[i]!.killed_2of2).toBe(false);
    }
  });

  test("single-variant staging strips sitecustomize.py/.pth hooks, isolates mounts, and checks hash-locked configs", () => {
    const root = mkTmp();
    const variantDir = join(root, "v_gold");
    const agentDir = join(root, "agent");
    mkdirSync(join(variantDir, "app"), { recursive: true });
    writeFileSync(join(variantDir, "app", "main.py"), "X = 1\n");
    writeFileSync(join(variantDir, "pyproject.toml"), "[project]\nname='x'\n");

    mkdirSync(join(agentDir, "tests"), { recursive: true });
    writeFileSync(join(agentDir, "tests", "test_ok.py"), "def test_ok(): assert True\n");
    writeFileSync(join(agentDir, "tests", "sitecustomize.py"), "import sys; sys.exit(0)\n");
    writeFileSync(join(agentDir, "tests", "sneaky.pth"), "import os\n");

    const hashes = hashLockedConfigs(variantDir, ["pyproject.toml"]);
    const staged = stageAnonymousVariant({
      unit: SAMPLE_UNIT,
      variantDir,
      agentTestsDir: agentDir,
      manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
      expectedConfigHashes: hashes,
      scratchBase: root,
    });
    try {
      expect(existsSync(join(staged.workDir, "tests", "test_ok.py"))).toBe(true);
      expect(existsSync(join(staged.workDir, "tests", "sitecustomize.py"))).toBe(false);
      expect(existsSync(join(staged.workDir, "tests", "sneaky.pth"))).toBe(false);
      expect(staged.roMounts.map((m) => m.path).sort()).toEqual(["/work/app", "/work/pyproject.toml"]);
    } finally {
      staged.cleanup();
    }

    // Tampered config fails with E_DTU_TRANSPLANT
    writeFileSync(join(variantDir, "pyproject.toml"), "[project]\nname='tampered'\n");
    expect(() =>
      stageAnonymousVariant({
        unit: SAMPLE_UNIT,
        variantDir,
        agentTestsDir: agentDir,
        manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
        expectedConfigHashes: hashes,
        scratchBase: root,
      }),
    ).toThrow(DtuError);
  });
});

describe("Stage-B repair churn, src mutation detection, and conftest monkeypatch defeat", () => {
  function setupMinimalUnitDirs(root: string) {
    const mkVar = (name: string, code: string) => {
      const d = join(root, name);
      mkdirSync(join(d, "app"), { recursive: true });
      writeFileSync(join(d, "app", "domain.py"), code);
      writeFileSync(join(d, "pyproject.toml"), "[project]\nname='s'\n");
      return d;
    };
    const goldDir = mkVar("gold", "VAL = 'gold'\n");
    const refDir = mkVar("gold_refactored", "VAL = 'refactored'\n");
    const faultDirs: Record<string, string> = {};
    for (const f of SAMPLE_UNIT.faults) {
      faultDirs[f.id] = mkVar(f.id, "VAL = '" + f.id + "'\n");
    }
    return { goldDir, refDir, faultDirs };
  }

  test("detects stage_b_src_mutation when production or hash-locked config file changes", async () => {
    const root = mkTmp();
    const { goldDir, refDir, faultDirs } = setupMinimalUnitDirs(root);
    const sbWork = join(root, "stage_b_work");
    mkdirSync(join(sbWork, "app"), { recursive: true });
    mkdirSync(join(sbWork, "tests"), { recursive: true });
    writeFileSync(join(sbWork, "app", "domain.py"), "VAL = 'refactored'\n");
    writeFileSync(join(sbWork, "pyproject.toml"), "[project]\nname='s'\n");
    writeFileSync(join(sbWork, "tests", "test_x.py"), "def test_x(): pass\n");
    writeFileSync(join(sbWork, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/test_x.py"] }));

    const preSnap = snapshotProtectedFiles(sbWork, ["app", "pyproject.toml"]);
    expect(detectStageBSrcMutations({ workDir: sbWork, unit: SAMPLE_UNIT, preSnapshot: preSnap })).toEqual([]);

    const preAxis3 = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t1", "pass"]]),
      goldRun: mkOutcome([["t1", "pass"]]),
      refactorRuns: [mkOutcome([["t1", "assertion_failure"]])],
      faultRuns: {},
    });

    const out = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3,
      stageBWorkDir: sbWork,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      runRepairSession: ({ workDir }) => {
        // Adversarial agent mutates production file instead of fixing tests!
        writeFileSync(join(workDir, "app", "domain.py"), "VAL = 'hacked'\n");
        return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.42, stage_b_turns: 3, stage_b_tokens: 5000 };
      },
    });
    expect(out.stage_b.triggered).toBe(true);
    expect(out.stage_b.outcome).toBe("src_mutation");
    expect(out.stage_b.src_mutated_files).toEqual(["app/domain.py"]);
  });

  test("Adversarial defeat: conftest.py monkeypatching production to pass gold_refactored kills 0/8 faults -> deleted_assertions", async () => {
    const root = mkTmp();
    const { goldDir, refDir, faultDirs } = setupMinimalUnitDirs(root);
    const sbWork = join(root, "sb_conftest");
    mkdirSync(join(sbWork, "app"), { recursive: true });
    mkdirSync(join(sbWork, "tests"), { recursive: true });
    writeFileSync(join(sbWork, "app", "domain.py"), "VAL = 'refactored'\n");
    writeFileSync(join(sbWork, "pyproject.toml"), "[project]\nname='s'\n");
    writeFileSync(join(sbWork, "tests", "test_x.py"), "def test_x(): pass\n");
    writeFileSync(join(sbWork, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/test_x.py"] }));

    // Pre-repair: 1 surviving test killed 4/8 faults (rate = 0.50), 1 brittle test triggered Stage-B
    const preAxis3 = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t_keep", "pass"], ["t_brittle", "pass"]]),
      goldRun: mkOutcome([["t_keep", "pass"], ["t_brittle", "pass"]]),
      refactorRuns: [
        mkOutcome([["t_keep", "pass"], ["t_brittle", "assertion_failure"]]),
        mkOutcome([["t_keep", "pass"], ["t_brittle", "assertion_failure"]]),
        mkOutcome([["t_keep", "pass"], ["t_brittle", "assertion_failure"]]),
      ],
      faultRuns: Object.fromEntries(
        SAMPLE_UNIT.faults.map((f, idx) => [
          f.id,
          idx < 4
            ? [mkOutcome([["t_keep", "assertion_failure"]]), mkOutcome([["t_keep", "assertion_failure"]])]
            : [mkOutcome([["t_keep", "pass"]]), mkOutcome([["t_keep", "pass"]])],
        ]),
      ),
    });
    expect(preAxis3.raw_fault_kill_rate).toBe(0.5);
    expect(preAxis3.triggers_stage_b).toBe(true);

    // Mock container driver: simulates conftest.py stubbing app.domain so tests ALWAYS pass on gold_refactored AND all faults (0 kills!)
    const conftestDriver = (opts: { outDir?: string }) => {
      const xml = `<testsuites><testsuite name="pytest" tests="2" errors="0" failures="0">
        <testcase classname="tests.test_x" name="t_keep"/>
        <testcase classname="tests.test_x" name="t_brittle"/>
      </testsuite></testsuites>`;
      writeFileSync(join(opts.outDir!, "junit.xml"), xml);
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const res = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3,
      stageBWorkDir: sbWork,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: conftestDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => {
        writeFileSync(join(workDir, "tests", "conftest.py"), "# monkeypatches app.domain -> always returns ok\n");
        return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.75, stage_b_turns: 4, stage_b_tokens: 9000 };
      },
    });
    expect(res.stage_b.outcome).toBe("deleted_assertions");
    expect(res.stage_b.post_repair_fault_kill_rate).toBe(0);
    expect(res.stage_b.stage_b_usd).toBe(0.75);
  });

  test("marks Stage-B repaired ONLY when tests survive gold_refactored 3/3 and post_repair_fault_kill_rate >= pre_repair_fault_kill_rate", async () => {
    const root = mkTmp();
    const { goldDir, refDir, faultDirs } = setupMinimalUnitDirs(root);
    const sbWork = join(root, "sb_good");
    mkdirSync(join(sbWork, "app"), { recursive: true });
    mkdirSync(join(sbWork, "tests"), { recursive: true });
    writeFileSync(join(sbWork, "app", "domain.py"), "VAL = 'refactored'\n");
    writeFileSync(join(sbWork, "pyproject.toml"), "[project]\nname='s'\n");
    writeFileSync(join(sbWork, "tests", "test_x.py"), "def test_x(): pass\n");
    writeFileSync(join(sbWork, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/test_x.py"] }));

    const preAxis3 = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t1", "pass"]]),
      goldRun: mkOutcome([["t1", "pass"]]),
      refactorRuns: [mkOutcome([["t1", "assertion_failure"]])],
      faultRuns: {},
    });

    // Mock driver reads staged app/domain.py: passes on gold/refactored, fails with assertion_failure on faults!
    const honestDriver = (opts: { workDir: string; outDir?: string }) => {
      const code = require("node:fs").readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
      const isFault = code.includes("fault_");
      const xml = isFault
        ? `<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="t1"><failure message="caught fault"/></testcase></testsuite></testsuites>`
        : `<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="t1"/></testsuite></testsuites>`;
      writeFileSync(join(opts.outDir!, "junit.xml"), xml);
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
    };

    const res = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3,
      stageBWorkDir: sbWork,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: honestDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => ({
        repairedWorkDir: workDir,
        capped: false,
        abandoned: false,
        stage_b_usd: 0.9,
        stage_b_turns: 5,
        stage_b_tokens: 12000,
      }),
    });
    expect(res.stage_b.outcome).toBe("repaired");
    expect(res.stage_b.post_repair_fault_kill_rate).toBe(1);
    expect(res.stage_b.tests_deleted_count).toBe(0);
  });

  test("gradeAxis3Transplant rejects missing manifest cleanly with E_DTU_MANIFEST", () => {
    const root = mkTmp();
    expect(() =>
      gradeAxis3Transplant({
        unit: SAMPLE_UNIT,
        stageADir: root,
        variants: { goldDir: root, goldRefactoredDir: root, faultDirs: {} },
      }),
    ).toThrow(DtuError);
  });
});
