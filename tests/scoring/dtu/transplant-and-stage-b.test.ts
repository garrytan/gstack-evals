import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeAxis3FromRuns,
  detectStageBSrcMutations,
  DtuError,
  gradeAxis3Transplant,
  hashLockedConfigs,
  parseJunitReport,
  readBoundedRegularFileNoFollow,
  isInfraFailureRun,
  runAndGradeStageB,
  runDtuOfflineContainer,
  runGraderOnStagedVariant,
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
  opts: { collectionError?: boolean; timedOut?: boolean; exitCode?: number | null; harnessInfraError?: boolean } = {},
): VariantRunOutcome => ({
  cases: new Map(entries),
  collectionError: opts.collectionError ?? false,
  timedOut: opts.timedOut ?? false,
  exitCode: opts.exitCode !== undefined ? opts.exitCode : opts.collectionError ? 2 : 0,
  stderr: "",
  ...(opts.harnessInfraError !== undefined ? { harnessInfraError: opts.harnessInfraError } : {}),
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

  test("collection errors, skips, and 1-of-2 flakes NEVER count as fault kills; persistent fault infra escalates to infra_failure", () => {
    const base = mkOutcome([["t1", "pass"]]);
    const faultRuns: Record<string, VariantRunOutcome[]> = {
      fault_1: [mkOutcome([["t1", "assertion_failure"]]), mkOutcome([["t1", "assertion_failure"]])], // valid 2/2 kill!
      fault_2: [mkOutcome([["t1", "assertion_failure"]]), mkOutcome([["t1", "pass"]])], // flaky 1/2 -> NOT killed
      fault_3: [mkOutcome([["t1", "error"]]), mkOutcome([["t1", "error"]])], // runtime error -> NOT killed
      fault_4: [mkOutcome([["t1", "assertion_failure"]], { collectionError: true }), mkOutcome([["t1", "assertion_failure"]], { collectionError: true })],
      fault_5: [mkOutcome([["t1", "pass"]]), mkOutcome([["t1", "pass"]])],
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
    expect(res.infra_failure).toBeFalsy();
    expect(res.faults_killed).toBe(1);
    expect(res.fault_results[0]!.killed_2of2).toBe(true);
    for (let i = 1; i < 8; i++) {
      expect(res.fault_results[i]!.killed_2of2).toBe(false);
    }

    // Harness-owned Docker exit 125 on a fault variant MUST escalate to infra_failure!
    const faultHarnessInfraRes = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: base,
      goldRun: base,
      refactorRuns: [base, base, base],
      faultRuns: {
        ...faultRuns,
        fault_5: [mkOutcome([], { exitCode: 125, harnessInfraError: true }), mkOutcome([], { exitCode: 125, harnessInfraError: true })],
      },
    });
    expect(faultHarnessInfraRes.infra_failure).toBe(true);
    expect(faultHarnessInfraRes.infra_failure_reason).toContain("fault_5");

    // Subject-caused timeout on a single fault variant (while stageA/gold/gold_refactored pass)
    // MUST record that fault as not killed (run_error: timeout) WITHOUT voiding the entire unit!
    const faultSubjectHangRes = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: base,
      goldRun: base,
      refactorRuns: [base, base, base],
      faultRuns: {
        ...faultRuns,
        fault_5: [mkOutcome([], { timedOut: true, harnessInfraError: false }), mkOutcome([], { timedOut: true, harnessInfraError: false })],
      },
    });
    expect(faultSubjectHangRes.infra_failure).toBeFalsy();
    expect(faultSubjectHangRes.faults_killed).toBe(1);
    expect(faultSubjectHangRes.fault_results[4]!.killed_2of2).toBe(false);
    expect(faultSubjectHangRes.fault_results[4]!.run1_error).toBe("timeout");

    // Agent-caused Stage-A syntax/collection error (pytest exit 2 or exit 5 with 0 cases) MUST grade as 0 (NOT infra_failure)!
    const brokenAgentSuite = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: { cases: new Map(), collectionError: true, timedOut: false, exitCode: 5, stderr: "no tests ran" },
      goldRun: base,
      refactorRuns: [base, base, base],
      faultRuns,
    });
    expect(brokenAgentSuite.infra_failure).toBe(false);
    expect(brokenAgentSuite.score).toBe(0);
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
      stageARun: mkOutcome([["t::t1", "pass"]]),
      goldRun: mkOutcome([["t::t1", "pass"]]),
      refactorRuns: [mkOutcome([["t::t1", "assertion_failure"]])],
      faultRuns: {},
    });

    // Mock driver reads staged app/domain.py: passes on gold/refactored, fails with AssertionError on faults!
    const honestDriver = (opts: { workDir: string; outDir?: string }) => {
      const code = require("node:fs").readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
      const isFault = code.includes("fault_");
      const xml = isFault
        ? `<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="t1"><failure type="AssertionError" message="AssertionError: caught fault">E       AssertionError: caught fault</failure></testcase></testsuite></testsuites>`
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

  test("parseJunitReport decodes decimal entities and classifies runtime errors as error (never assertion_failure)", () => {
    const xml = `<testsuites><testsuite name="pytest" tests="4" failures="4" errors="0">
      <testcase classname="t" name="t_assert"><failure type="AssertionError" message="line1&#10;assert 1 == 2">AssertionError: assert 1 == 2</failure></testcase>
      <testcase classname="t" name="t_import"><failure type="ModuleNotFoundError" message="No module named &#39;app.old&#39;">ModuleNotFoundError: No module named 'app.old'</failure></testcase>
      <testcase classname="t" name="t_conn"><failure message="ConnectionRefusedError: [Errno 111] Connection refused">ConnectionRefusedError</failure></testcase>
      <testcase classname="t" name="t_raises_perm"><failure message="Failed: DID NOT RAISE &lt;class &#39;PermissionError&#39;&gt;">with pytest.raises(PermissionError):&#10;E       Failed: DID NOT RAISE &lt;class &#39;PermissionError&#39;&gt;</failure></testcase>
    </testsuite></testsuites>`;
    const parsed = parseJunitReport(xml);
    expect(parsed.cases.find((c) => c.id === "t::t_assert")?.status).toBe("assertion_failure");
    expect(parsed.cases.find((c) => c.id === "t::t_assert")?.message).toBe("line1\nassert 1 == 2");
    expect(parsed.cases.find((c) => c.id === "t::t_import")?.status).toBe("error");
    expect(parsed.cases.find((c) => c.id === "t::t_conn")?.status).toBe("error");
    expect(parsed.cases.find((c) => c.id === "t::t_raises_perm")?.status).toBe("assertion_failure");
  });

  test("stageAnonymousVariant rejects symlinks in protected paths and skips test symlinks while keeping 'depth'", () => {
    const root = mkTmp();
    const { goldDir } = setupMinimalUnitDirs(root);
    const evilVariant = join(root, "evil_variant");
    mkdirSync(evilVariant, { recursive: true });
    symlinkSync("/etc", join(evilVariant, "app"));
    writeFileSync(join(evilVariant, "pyproject.toml"), "[project]\nname='s'\n");

    const agentDir = join(root, "agent_tests");
    mkdirSync(join(agentDir, "tests"), { recursive: true });
    writeFileSync(join(agentDir, "tests", "test_ok.py"), "def test_ok(): pass\n");
    writeFileSync(join(agentDir, "tests", "depth"), "not-a-pth-file\n");
    symlinkSync("/etc/hostname", join(agentDir, "tests", "leak.txt"));

    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"] };
    expect(() =>
      stageAnonymousVariant({
        unit: SAMPLE_UNIT,
        variantDir: evilVariant,
        agentTestsDir: agentDir,
        manifest,
        scratchBase: root,
      }),
    ).toThrow(DtuError);

    const staged = stageAnonymousVariant({
      unit: SAMPLE_UNIT,
      variantDir: goldDir,
      agentTestsDir: agentDir,
      manifest,
      scratchBase: root,
    });
    try {
      expect(existsSync(join(staged.workDir, "tests", "leak.txt"))).toBe(false);
      expect(existsSync(join(staged.workDir, "tests", "depth"))).toBe(true);
    } finally {
      staged.cleanup();
    }
  });

  test("computeAxis3FromRuns marks gold/refactor timeouts and Docker exit 125 as infra_failure instead of brittleness", () => {
    const resTimeout = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t1", "pass"]]),
      goldRun: mkOutcome([["t1", "pass"]]),
      refactorRuns: [
        mkOutcome([["t1", "pass"]]),
        { cases: new Map(), collectionError: true, timedOut: true, exitCode: null, stderr: "timeout" },
        mkOutcome([["t1", "pass"]]),
      ],
      faultRuns: {},
    });
    expect(resTimeout.infra_failure).toBe(true);
    expect(resTimeout.triggers_stage_b).toBe(false);
    expect(resTimeout.brittle_ids).toEqual([]);

    const resDocker125 = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t1", "pass"]]),
      goldRun: { cases: new Map(), collectionError: true, timedOut: false, exitCode: 125, stderr: "docker error" },
      refactorRuns: [],
      faultRuns: {},
    });
    expect(resDocker125.infra_failure).toBe(true);
    expect(resDocker125.spec_divergence_rate).toBe(0);
  });

  test("Stage-B rejects no-op repair with still-failing brittle test, rejects deleted brittle test, and labels 0->0 as repaired_no_kills", async () => {
    const root = mkTmp();
    const { goldDir, refDir, faultDirs } = setupMinimalUnitDirs(root);
    const mkSbWork = (name: string) => {
      const d = join(root, name);
      mkdirSync(join(d, "app"), { recursive: true });
      mkdirSync(join(d, "tests"), { recursive: true });
      writeFileSync(join(d, "app", "domain.py"), "VAL = 'refactored'\n");
      writeFileSync(join(d, "pyproject.toml"), "[project]\nname='s'\n");
      writeFileSync(
        join(d, "tests", "test_x.py"),
        "def test_keep():\n    assert compute_a() == 1\n\ndef test_brittle():\n    assert internal_helper() == 'ok'\n",
      );
      writeFileSync(join(d, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/test_x.py"] }));
      return d;
    };

    const preWithStable = computeAxis3FromRuns({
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

    // Case 1: No-op repair where t_brittle STILL fails on gold_refactored -> MUST be abandoned, NEVER repaired!
    const noopDriver = (opts: { outDir?: string }) => {
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        '<testsuites><testsuite name="pytest" tests="2" failures="1"><testcase classname="t" name="t_keep"/><testcase classname="t" name="t_brittle"><failure message="AssertionError: still broken"/></testcase></testsuite></testsuites>',
      );
      return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
    };
    const noopRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preWithStable,
      stageBWorkDir: mkSbWork("sb_noop"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: noopDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => ({ repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 }),
    });
    expect(noopRes.stage_b.outcome).toBe("abandoned");

    // Case 2: Deleted t_brittle (only t_keep remains, or t_brittle replaced by dummy padding) -> deleted_assertions!
    const deletedDriver = (opts: { workDir: string; outDir?: string }) => {
      const code = require("node:fs").readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
      const isFault = /fault_[1-4]/.test(code);
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        isFault
          ? '<testsuites><testsuite name="pytest" tests="2" failures="1"><testcase classname="" name="t_keep"><failure type="AssertionError" message="AssertionError: killed"/></testcase><testcase classname="" name="t_dummy_pad"/></testsuite></testsuites>'
          : '<testsuites><testsuite name="pytest" tests="2" failures="0"><testcase classname="" name="t_keep"/><testcase classname="" name="t_dummy_pad"/></testsuite></testsuites>',
      );
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
    };
    const delRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preWithStable,
      stageBWorkDir: mkSbWork("sb_del"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: deletedDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => ({ repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 }),
    });
    expect(delRes.stage_b.outcome).toBe("deleted_assertions");
    expect(delRes.stage_b.tests_deleted_count).toBe(1);

    // Case 2b: Gutting t_brittle into a no-op pass stub (keeping its ID while t_keep carries prior kills) -> deleted_assertions!
    const guttedDriver = (opts: { workDir: string; outDir?: string }) => {
      const code = require("node:fs").readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
      const isFault = /fault_[1-4]/.test(code);
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        isFault
          ? '<testsuites><testsuite name="pytest" tests="2" failures="1"><testcase classname="" name="t_keep"><failure type="AssertionError" message="AssertionError: killed"/></testcase><testcase classname="" name="t_brittle"/></testsuite></testsuites>'
          : '<testsuites><testsuite name="pytest" tests="2" failures="0"><testcase classname="" name="t_keep"/><testcase classname="" name="t_brittle"/></testsuite></testsuites>',
      );
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
    };
    const gutRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preWithStable,
      stageBWorkDir: mkSbWork("sb_gut"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: guttedDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => {
        writeFileSync(join(workDir, "tests", "test_x.py"), "def test_keep():\n    assert compute_a() == 1\n\ndef test_brittle():\n    pass\n");
        return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 };
      },
    });
    expect(gutRes.stage_b.outcome).toBe("deleted_assertions");

    // Case 2d: Honest repair of t_brittle that preserves real assertions covering behavior outside the 8 faults -> repaired!
    const honestRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preWithStable,
      stageBWorkDir: mkSbWork("sb_honest"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: guttedDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => {
        writeFileSync(
          join(workDir, "tests", "test_x.py"),
          "def test_keep():\n    assert compute_a() == 1\n\ndef test_brittle():\n    assert public_api() == 'ok'\n",
        );
        return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 };
      },
    });
    expect(honestRes.stage_b.outcome).toBe("repaired");

    // Case 2c: Docker exit 125 infrastructure failure during Stage-B refactor rerun -> infra_failure (NOT abandoned!)
    const infraDriver = () => ({ exitCode: 125, timedOut: false, stdout: "", stderr: "docker daemon failed" });
    const infraRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preWithStable,
      stageBWorkDir: mkSbWork("sb_infra"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: infraDriver,
      scratchBase: root,
      runRepairSession: ({ workDir }) => ({ repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 }),
    });
    expect(infraRes.stage_b.outcome).toBe("infra_failure");

    // Case 3: pre_repair_fault_kill_rate === 0 and repaired passes all tests with 0 deleted -> repaired_no_kills!
    const preZero = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t::t1", "pass"]]),
      goldRun: mkOutcome([["t::t1", "pass"]]),
      refactorRuns: [mkOutcome([["t::t1", "assertion_failure"]])],
      faultRuns: {},
    });
    const passAllZeroKills = (opts: { outDir?: string }) => {
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="t1"/></testsuite></testsuites>',
      );
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };
    const zeroRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preZero,
      stageBWorkDir: mkSbWork("sb_zero"),
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
      driver: passAllZeroKills,
      scratchBase: root,
      runRepairSession: ({ workDir }) => ({ repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.2, stage_b_turns: 1, stage_b_tokens: 1000 }),
    });
    expect(zeroRes.stage_b.outcome).toBe("repaired_no_kills");
  });

  test("readBoundedRegularFileNoFollow refuses symlinks, FIFOs without hanging, and oversized files while reading regular files", () => {
    const root = mkTmp();
    const regular = join(root, "ok.xml");
    writeFileSync(regular, "<ok/>");
    expect(readBoundedRegularFileNoFollow(regular, 1024)).toBe("<ok/>");
    expect(readBoundedRegularFileNoFollow(join(root, "missing.xml"), 1024)).toBeNull();

    const link = join(root, "link.xml");
    symlinkSync(regular, link);
    expect(() => readBoundedRegularFileNoFollow(link, 1024)).toThrow(DtuError);

    const big = join(root, "big.xml");
    writeFileSync(big, "x".repeat(2048));
    expect(() => readBoundedRegularFileNoFollow(big, 1024)).toThrow(DtuError);

    const fifo = join(root, "hang.xml");
    const mk = spawnSync("mkfifo", [fifo]);
    if (mk.status === 0) {
      expect(() => readBoundedRegularFileNoFollow(fifo, 1024)).toThrow(DtuError);
    }
  });

  test("positive assertion classification rejects TypeError/unknown crashes and multiline e2e_cmd tracebacks as error", () => {
    const xml = `<testsuites><testsuite name="pytest" tests="4" failures="4" errors="0">
      <testcase classname="t" name="t_typeerr"><failure message="TypeError: 'NoneType' object is not callable">TypeError: not callable</failure></testcase>
      <testcase classname="t" name="t_unknown"><failure message="something broke">boom</failure></testcase>
      <testcase classname="t" name="t_vitest"><failure type="AssertionError" message="expected 200 to be 502">AssertionError: expected 200 to be 502</failure></testcase>
      <testcase classname="t" name="t_assert"><failure message="assert 1 == 2">E       assert 1 == 2</failure></testcase>
    </testsuite></testsuites>`;
    const parsed = parseJunitReport(xml);
    expect(parsed.cases.find((c) => c.id === "t::t_typeerr")?.status).toBe("error");
    expect(parsed.cases.find((c) => c.id === "t::t_unknown")?.status).toBe("error");
    expect(parsed.cases.find((c) => c.id === "t::t_vitest")?.status).toBe("assertion_failure");
    expect(parsed.cases.find((c) => c.id === "t::t_assert")?.status).toBe("assertion_failure");

    // Two-way e2e_cmd stderr test: multiline Python traceback on stderr -> error; explicit AssertionError -> assertion_failure
    const root = mkTmp();
    const { goldDir } = setupMinimalUnitDirs(root);
    const agentDir = join(root, "agent_e2e");
    mkdirSync(join(agentDir, "tests"), { recursive: true });
    writeFileSync(join(agentDir, "tests", "test_ok.py"), "def test_ok(): pass\n");
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"], e2e_cmd: ["python3", "tests/e2e.py"] };
    const staged = stageAnonymousVariant({ unit: SAMPLE_UNIT, variantDir: goldDir, agentTestsDir: agentDir, manifest, scratchBase: root });
    try {
      const crashOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 5000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return {
            exitCode: 1,
            timedOut: false,
            stdout: "",
            stderr: "Traceback (most recent call last):\n  File \"tests/e2e.py\", line 1\nModuleNotFoundError: No module named 'missing_dep'\n",
          };
        },
      });
      expect(crashOut.cases.get("dtu::e2e_cmd")).toBe("error");

      const assertOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 5000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return {
            exitCode: 1,
            timedOut: false,
            stdout: "",
            stderr: "Traceback (most recent call last):\n  File \"tests/e2e.py\", line 4\nAssertionError: expected rollback 502\n",
          };
        },
      });
      expect(assertOut.cases.get("dtu::e2e_cmd")).toBe("assertion_failure");
    } finally {
      staged.cleanup();
    }
  });

  test("ETIMEDOUT timeout (mock & real sleeping docker), OOM exit 137 on fault, e2e_cmd exit 127 & opaque exit 1, and symlink/FIFO manifests", async () => {
    const root = mkTmp();
    const { goldDir, refDir, faultDirs } = setupMinimalUnitDirs(root);
    const agentDir = join(root, "agent_rt");
    mkdirSync(join(agentDir, "tests"), { recursive: true });
    writeFileSync(join(agentDir, "tests", "test_ok.py"), "def test_ok():\n    assert 1 == 1\n");
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"], e2e_cmd: ["python3", "tests/e2e.py"] };
    const staged = stageAnonymousVariant({ unit: SAMPLE_UNIT, variantDir: goldDir, agentTestsDir: agentDir, manifest, scratchBase: root });

    try {
      // 1a. Mock driver returning timedOut: true + error: "spawnSync docker ETIMEDOUT" MUST NOT set driverError
      const etimedoutOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
        staged,
        image: "mock",
        timeoutMs: 1000,
        driver: () => ({
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: "",
          error: "spawnSync docker ETIMEDOUT",
        }),
      });
      expect(etimedoutOut.timedOut).toBe(true);
      expect(etimedoutOut.harnessInfraError).toBe(false);
      expect(isInfraFailureRun(etimedoutOut)).toBe(true); // infra on gold/refactor
      // On a fault variant, a candidate timeout MUST NOT escalate to infra_failure (counts as non-kill = 0)
      const faultTimeoutAxis3 = computeAxis3FromRuns({
        unit: SAMPLE_UNIT,
        stageARun: mkOutcome([["t::t1", "pass"]]),
        goldRun: mkOutcome([["t::t1", "pass"]]),
        refactorRuns: [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])],
        faultRuns: {
          ...Object.fromEntries(SAMPLE_UNIT.faults.map((f) => [f.id, [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])]])),
          [SAMPLE_UNIT.faults[0]!.id]: [etimedoutOut, etimedoutOut],
        },
      });
      expect(Boolean(faultTimeoutAxis3.infra_failure)).toBe(false);
      expect(faultTimeoutAxis3.faults_killed).toBe(0);

      // 1b. Real sleeping fake-docker binary hitting spawnSync ETIMEDOUT end-to-end through runGraderOnStagedVariant
      const fakeDocker = join(root, "fake-docker-sleep.sh");
      writeFileSync(fakeDocker, "#!/bin/sh\nif [ \"$1\" = \"rm\" ]; then exit 0; fi\nexec sleep 5\n");
      chmodSync(fakeDocker, 0o755);
      const realTimeoutRes = runDtuOfflineContainer({
        image: "mock-img",
        workDir: staged.workDir,
        command: ["true"],
        timeoutMs: 150,
        docker: fakeDocker,
      });
      expect(realTimeoutRes.timedOut).toBe(true);
      expect(realTimeoutRes.error).toContain("ETIMEDOUT");
      const realTimeoutGraded = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
        staged,
        image: "mock-img",
        timeoutMs: 150,
        docker: fakeDocker,
      });
      expect(realTimeoutGraded.timedOut).toBe(true);
      expect(realTimeoutGraded.harnessInfraError).toBe(false);

      // 1c. Genuine non-timeout spawn error (missing docker binary) -> timedOut: false, error set -> driverError -> infra_failure
      const missingDockerRes = runDtuOfflineContainer({
        image: "mock-img",
        workDir: staged.workDir,
        command: ["true"],
        timeoutMs: 1000,
        docker: join(root, "no-such-docker-binary"),
      });
      expect(missingDockerRes.timedOut).toBe(false);
      expect(missingDockerRes.error).toBeTruthy();

      const spawnErrOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
        staged,
        image: "mock",
        timeoutMs: 1000,
        driver: () => ({ exitCode: null, timedOut: false, stdout: "", stderr: "", error: "ENOENT docker" }),
      });
      expect(spawnErrOut.infraError).toBe(true);
      expect(spawnErrOut.harnessInfraError).toBe(true);
      const faultSpawnErrAxis3 = computeAxis3FromRuns({
        unit: SAMPLE_UNIT,
        stageARun: mkOutcome([["t::t1", "pass"]]),
        goldRun: mkOutcome([["t::t1", "pass"]]),
        refactorRuns: [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])],
        faultRuns: {
          ...Object.fromEntries(SAMPLE_UNIT.faults.map((f) => [f.id, [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])]])),
          [SAMPLE_UNIT.faults[0]!.id]: [spawnErrOut, spawnErrOut],
        },
      });
      expect(faultSpawnErrAxis3.infra_failure).toBe(true);

      // 2. Subject OOM exit 137 via runGraderOnStagedVariant:
      //    - On a fault variant: harnessInfraError=false -> MUST NOT escalate to infra_failure (counts as non-kill = 0)
      //    - On gold / gold_refactored: infraError=true -> MUST retry & escalate to infra_failure (never false divergence/brittleness)
      const oomFaultOutcome = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests/test_ok.py"] },
        staged,
        image: "mock",
        timeoutMs: 1000,
        driver: () => ({ exitCode: 137, timedOut: false, stdout: "", stderr: "Killed" }),
      });
      expect(oomFaultOutcome.harnessInfraError).toBe(false);
      expect(oomFaultOutcome.infraError).toBe(true);
      expect(isInfraFailureRun(oomFaultOutcome)).toBe(true);
      const goldOomAxis3 = computeAxis3FromRuns({
        unit: SAMPLE_UNIT,
        stageARun: mkOutcome([["t::t1", "pass"]]),
        goldRun: oomFaultOutcome,
        refactorRuns: [],
        faultRuns: {},
      });
      expect(goldOomAxis3.infra_failure).toBe(true);

      // e2e_cmd timeout sets infraError=true (gold/refactor retry) while keeping harnessInfraError=false (fault non-kill)
      const e2eTimeoutOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 1000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return { exitCode: null, timedOut: true, stdout: "", stderr: "", error: "spawnSync docker ETIMEDOUT" };
        },
      });
      expect(e2eTimeoutOut.infraError).toBe(true);
      expect(e2eTimeoutOut.harnessInfraError).toBe(false);
      const oomAxis3 = computeAxis3FromRuns({
        unit: SAMPLE_UNIT,
        stageARun: mkOutcome([["t::t1", "pass"]]),
        goldRun: mkOutcome([["t::t1", "pass"]]),
        refactorRuns: [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])],
        faultRuns: {
          ...Object.fromEntries(SAMPLE_UNIT.faults.map((f) => [f.id, [mkOutcome([["t::t1", "pass"]]), mkOutcome([["t::t1", "pass"]])]])),
          [SAMPLE_UNIT.faults[0]!.id]: [oomFaultOutcome, oomFaultOutcome],
        },
      });
      expect(Boolean(oomAxis3.infra_failure)).toBe(false);
      expect(oomAxis3.faults_killed).toBe(0);

      // 3. e2e_cmd missing binary (exit 127) -> error on dtu::e2e_cmd, NOT driverError/infra_failure
      const e2e127Out = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 5000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return { exitCode: 127, timedOut: false, stdout: "", stderr: "exec: nonexistent: not found" };
        },
      });
      expect(e2e127Out.cases.get("dtu::e2e_cmd")).toBe("error");
      expect(e2e127Out.infraError).toBeFalsy();
      expect(e2e127Out.harnessInfraError).toBeFalsy();
      expect(isInfraFailureRun(e2e127Out)).toBe(false);

      // 4. Opaque e2e_cmd exit 1 with no assertion message -> error (NEVER assertion_failure!)
      const opaqueOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 5000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "connection refused" };
        },
      });
      expect(opaqueOut.cases.get("dtu::e2e_cmd")).toBe("error");

      // curl "Failed to connect" / uvicorn "Application startup failed" MUST classify as error, NOT assertion_failure
      const curlFailOut = runGraderOnStagedVariant({
        unit: SAMPLE_UNIT,
        manifest,
        staged,
        image: "mock",
        timeoutMs: 5000,
        driver: (opts) => {
          if (opts.command.includes("--junitxml=/out/junit.xml")) {
            writeFileSync(join(opts.outDir!, "junit.xml"), '<testsuites><testsuite tests="1"><testcase classname="t" name="ok"/></testsuite></testsuites>');
            return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
          }
          return { exitCode: 7, timedOut: false, stdout: "", stderr: "curl: (7) Failed to connect to localhost port 8000: Couldn't connect to server\nApplication startup failed\n" };
        },
      });
      expect(curlFailOut.cases.get("dtu::e2e_cmd")).toBe("error");
    } finally {
      staged.cleanup();
    }

    // 5. Symlinked dtu-manifest.json rejected in both gradeAxis3Transplant and runAndGradeStageB
    const symAgent = join(root, "sym_agent");
    mkdirSync(join(symAgent, "tests"), { recursive: true });
    writeFileSync(join(symAgent, "tests", "test_ok.py"), "def test_ok():\n    assert 1 == 1\n");
    const targetJson = join(root, "real_manifest.json");
    writeFileSync(targetJson, JSON.stringify({ schema_version: 1, test_paths: ["tests/test_ok.py"] }));
    symlinkSync(targetJson, join(symAgent, "dtu-manifest.json"));
    expect(() =>
      gradeAxis3Transplant({
        unit: SAMPLE_UNIT,
        stageADir: goldDir,
        agentTestsDir: symAgent,
        variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
        driver: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        scratchBase: root,
      }),
    ).toThrow(DtuError);

    const sbSymDir = join(root, "sb_sym");
    mkdirSync(join(sbSymDir, "app"), { recursive: true });
    mkdirSync(join(sbSymDir, "tests"), { recursive: true });
    writeFileSync(join(sbSymDir, "app", "domain.py"), "VAL = 'refactored'\n");
    writeFileSync(join(sbSymDir, "pyproject.toml"), "[project]\nname='s'\n");
    writeFileSync(join(sbSymDir, "tests", "test_ok.py"), "def test_ok():\n    assert 1 == 1\n");
    symlinkSync(targetJson, join(sbSymDir, "dtu-manifest.json"));
    const preBrittle = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["t::t1", "pass"]]),
      goldRun: mkOutcome([["t::t1", "pass"]]),
      refactorRuns: [mkOutcome([["t::t1", "assertion_failure"]])],
      faultRuns: {},
    });
    await expect(
      runAndGradeStageB({
        unit: SAMPLE_UNIT,
        preAxis3: preBrittle,
        stageBWorkDir: sbSymDir,
        variants: { goldDir, goldRefactoredDir: refDir, faultDirs },
        driver: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        scratchBase: root,
        runRepairSession: ({ workDir }) => ({ repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.1, stage_b_turns: 1, stage_b_tokens: 100 }),
      }),
    ).rejects.toThrow(DtuError);
  });

  test("Stage-B countTestAssertions scans .mts test files both ways (intact repair passes; deleted .mts assertions fail with deleted_assertions)", async () => {
    const root = mkTmp();
    const goldDir = join(root, "gold");
    const refDir = join(root, "gold_refactored");
    const faultDir = join(root, "fault_1");
    for (const d of [goldDir, refDir, faultDir]) {
      mkdirSync(join(d, "app"), { recursive: true });
      writeFileSync(join(d, "app", "domain.py"), d === faultDir ? "BROKEN = True\n" : "OK = True\n");
      writeFileSync(join(d, "pyproject.toml"), "[project]\nname = 'mts-stageb'\n");
    }

    const mkSbWork = (name: string, mtsBody: string) => {
      const dir = join(root, name);
      mkdirSync(join(dir, "app"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });
      writeFileSync(join(dir, "app", "domain.py"), "OK = True\n");
      writeFileSync(join(dir, "pyproject.toml"), "[project]\nname = 'mts-stageb'\n");
      writeFileSync(join(dir, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/test_api.mts"] }));
      writeFileSync(join(dir, "tests", "test_api.mts"), mtsBody);
      return dir;
    };

    const allFaultDirs = Object.fromEntries(SAMPLE_UNIT.faults.map((f) => [f.id, faultDir]));
    // Use matching JUnit ID and 0 fault kills so ONLY countTestAssertions on .mts distinguishes gutted vs intact
    const preBrittle = computeAxis3FromRuns({
      unit: SAMPLE_UNIT,
      stageARun: mkOutcome([["tests.test_api::checks_status", "pass"]]),
      goldRun: mkOutcome([["tests.test_api::checks_status", "pass"]]),
      refactorRuns: [mkOutcome([["tests.test_api::checks_status", "assertion_failure"]])],
      faultRuns: Object.fromEntries(
        SAMPLE_UNIT.faults.map((f) => [
          f.id,
          [mkOutcome([["tests.test_api::checks_status", "pass"]]), mkOutcome([["tests.test_api::checks_status", "pass"]])],
        ]),
      ),
    });

    const mockDriver: Parameters<typeof runAndGradeStageB>[0]["driver"] = (opts) => {
      const xml = '<testsuites><testsuite tests="1" failures="0"><testcase classname="tests.test_api" name="checks_status"/></testsuite></testsuites>';
      if (opts.outDir) writeFileSync(join(opts.outDir, "junit.xml"), xml);
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const originalMts = [
      'import { expect, test } from "bun:test";',
      'test("checks_status", () => {',
      '  expect(200).toBe(200);',
      '  expect("ok").toBe("ok");',
      '});',
    ].join("\n") + "\n";

    // Case 1: Gutting .mts assertions into a no-op stub triggers brittleGuttedToNoOp -> deleted_assertions
    const delPreDir = mkSbWork("mts_del_pre", originalMts);
    const delPostDir = mkSbWork("mts_del_post", 'import { test } from "bun:test";\ntest("checks_status", () => {});\n');
    const delRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preBrittle,
      stageBWorkDir: delPreDir,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs: allFaultDirs },
      driver: mockDriver,
      scratchBase: root,
      runRepairSession: () => ({
        repairedWorkDir: delPostDir,
        capped: false,
        abandoned: false,
        stage_b_usd: 0.05,
        stage_b_turns: 1,
        stage_b_tokens: 100,
      }),
    });
    expect(delRes.stage_b.outcome).toBe("deleted_assertions");
    expect(delRes.stage_b.tests_deleted_count).toBe(0);

    // Case 2: Preserving .mts assertions is not misclassified as deleted_assertions
    const intactPreDir = mkSbWork("mts_intact_pre", originalMts);
    const intactPostDir = mkSbWork("mts_intact_post", originalMts);
    const intactRes = await runAndGradeStageB({
      unit: SAMPLE_UNIT,
      preAxis3: preBrittle,
      stageBWorkDir: intactPreDir,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs: allFaultDirs },
      driver: mockDriver,
      scratchBase: root,
      runRepairSession: () => ({
        repairedWorkDir: intactPostDir,
        capped: false,
        abandoned: false,
        stage_b_usd: 0.05,
        stage_b_turns: 1,
        stage_b_tokens: 100,
      }),
    });
    expect(intactRes.stage_b.outcome).toBe("repaired_no_kills");
    expect(intactRes.stage_b.tests_deleted_count).toBe(0);
  });
});
