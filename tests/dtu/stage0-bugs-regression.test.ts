import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildGraderTestCommand,
  buildPythonTimeoutPluginSource,
  computeAxis3FromRuns,
  DEFAULT_PYTHON_ITEM_TIMEOUT_S,
  GRADER_PYTEST_PLUGIN_DIR,
  GRADER_PYTEST_PLUGIN_NAME,
  parseJunitReport,
  DEFAULT_E2E_CMD_TIMEOUT_MS,
  DEFAULT_VARIANT_TIMEOUT_MS,
  gradeAxis3Transplant,
  hashLockedConfigs,
  isRedundantE2eCommand,
  loadUnitLayout,
  normalizeE2eCommand,
  PYTHON_ANTIVACUITY_RUNNER,
  runGraderOnStagedVariant,
  runOfflineOracleAxes,
  stageAnonymousVariant,
  NODE_ANTIVACUITY_RUNNER,
  type DtuUnitMeta,
  type VariantRunOutcome,
} from "../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = (prefix = "dtu-s0-reg-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function detectImage(candidates: readonly string[]): string | null {
  const docker = process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const ping = spawnSync(docker, ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 5000 });
  if (ping.status !== 0) return null;
  for (const tag of candidates) {
    const img = spawnSync(docker, ["image", "inspect", tag], { encoding: "utf8", timeout: 5000 });
    if (img.status === 0) return tag;
  }
  return null;
}

const LIVE_PY_IMAGE = detectImage(["gstack-evals-dtu-py:dev", "gstack-evals-dtu-py:latest"]);
const HAS_LOCAL_PYTEST =
  spawnSync("python3", ["-B", "-m", "pytest", "--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  }).status === 0;
const LIVE_TS_IMAGE = detectImage(["gstack-evals-dtu-node:dev", "gstack-evals-dtu-ts:dev", "gstack-evals-dtu-ts:latest"]);

const PY_UNIT: DtuUnitMeta = {
  schema_version: 1,
  id: "unit-py-bug1",
  cluster: "unit-py-bug1",
  domain: "flags",
  language: "python",
  stratum: "greenfield",
  app_entry: ["uvicorn", "app.main:app"],
  health_path: "/health",
  services: [{ name: "fs", env_var: "DTU_FLAGSTORE_BASE_URL", provenance: "official-openapi-v3", contract_file: "contracts/fs.json" }],
  production_paths: ["app"],
  config_lock_paths: ["pyproject.toml"],
  test_roots: ["tests"],
  faults: [
    { id: "fault_1", category: "cross-service", defect_kind: "semantic", description: "missing rollback" },
    { id: "fault_2", category: "local-invariant", defect_kind: "semantic", description: "hmac bypass" },
  ],
};

const TS_UNIT: DtuUnitMeta = {
  ...PY_UNIT,
  id: "unit-ts-bug3",
  cluster: "unit-ts-bug3",
  language: "typescript",
  app_entry: ["tsx", "src/server.mts"],
  production_paths: ["src"],
  config_lock_paths: ["package.json"],
};

describe("Stage-0 Bug #1: Python Axis-3 --continue-on-collection-errors + JUnit filtering (two-way)", () => {
  test("buildGraderTestCommand includes --continue-on-collection-errors for Python", () => {
    const cmd = buildGraderTestCommand("python", ["tests"]);
    expect(cmd).toContain("--continue-on-collection-errors");
    expect(cmd).toContain("--junitxml=/out/junit.xml");
  });

  test("preserves valid tests and kills faults alongside a collection-errored helper module, without crediting the broken module", () => {
    const root = mkTmp();
    const variantDir = join(root, "variant");
    const testsDir = join(root, "agent");
    mkdirSync(join(variantDir, "app"), { recursive: true });
    mkdirSync(join(testsDir, "tests"), { recursive: true });
    writeFileSync(join(variantDir, "pyproject.toml"), "[project]\nname='demo'\n");
    writeFileSync(join(variantDir, "app", "main.py"), "x = 1\n");
    writeFileSync(join(testsDir, "tests", "test_internal.py"), "from app.clients.private import Missing\n");
    writeFileSync(join(testsDir, "tests", "test_e2e.py"), "def test_rollback(): assert True\n");

    const staged = stageAnonymousVariant({
      unit: PY_UNIT,
      variantDir,
      agentTestsDir: testsDir,
      manifest: { schema_version: 1, test_paths: ["tests"] },
    });

    try {
      // Simulate gold run: broken internal import (exit 2) + valid E2E test passes
      const goldOutcome = runGraderOnStagedVariant({
        unit: PY_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"] },
        staged,
        image: "mock-py",
        timeoutMs: 30_000,
        driver: (dOpts) => {
          expect(dOpts.command).toContain("--continue-on-collection-errors");
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="1" failures="0" skipped="0" tests="2">
    <testcase classname="" name="tests.test_internal" time="0.000">
      <error message="collection failure">ImportError: cannot import name 'Missing'</error>
    </testcase>
    <testcase classname="tests.test_e2e" name="test_rollback" time="0.010"/>
  </testsuite>
</testsuites>`,
          );
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(goldOutcome.collectionError).toBe(false);
      expect(goldOutcome.infraError).toBe(false);
      expect(goldOutcome.cases.get("tests.test_e2e::test_rollback")).toBe("pass");
      expect(goldOutcome.cases.get("tests.test_internal")).toBe("error");

      // Simulate fault_1 run: broken internal import STILL errors, valid E2E test fails assertion -> kills fault_1!
      const faultOutcome = runGraderOnStagedVariant({
        unit: PY_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"] },
        staged,
        image: "mock-py",
        timeoutMs: 30_000,
        driver: (dOpts) => {
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="1" failures="1" skipped="0" tests="2">
    <testcase classname="" name="tests.test_internal" time="0.000">
      <error message="collection failure">ImportError: cannot import name 'Missing'</error>
    </testcase>
    <testcase classname="tests.test_e2e" name="test_rollback" time="0.010">
      <failure message="AssertionError: expected 502, got 200">AssertionError: expected 502</failure>
    </testcase>
  </testsuite>
</testsuites>`,
          );
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(faultOutcome.collectionError).toBe(false);
      expect(faultOutcome.cases.get("tests.test_e2e::test_rollback")).toBe("assertion_failure");
      expect(faultOutcome.cases.get("tests.test_internal")).toBe("error");

      // End-to-end Axis 3 aggregation: stage_a passed both, gold failed test_internal collection only
      const stageA: VariantRunOutcome = {
        cases: new Map([
          ["tests.test_internal", "pass"],
          ["tests.test_e2e::test_rollback", "pass"],
        ]),
        collectionError: false,
        timedOut: false,
        exitCode: 0,
        stderr: "",
      };
      const axis3 = computeAxis3FromRuns({
        unit: PY_UNIT,
        stageARun: stageA,
        goldRun: goldOutcome,
        refactorRuns: [goldOutcome, goldOutcome, goldOutcome],
        faultRuns: {
          fault_1: [faultOutcome, faultOutcome],
          fault_2: [goldOutcome, goldOutcome],
        },
      });
      expect(Boolean(axis3.infra_failure)).toBe(false);
      expect(axis3.gold_passing_ids).toEqual(["tests.test_e2e::test_rollback"]);
      expect(axis3.surviving_ids).toEqual(["tests.test_e2e::test_rollback"]);
      expect(axis3.spec_divergence_ids).toEqual(["tests.test_internal"]);
      expect(axis3.faults_killed).toBe(1);
      expect(axis3.fault_results.find((f) => f.fault_id === "fault_1")?.killing_test_ids).toEqual(["tests.test_e2e::test_rollback"]);
      expect(axis3.fault_results.find((f) => f.fault_id === "fault_2")?.killed_2of2).toBe(false);
    } finally {
      staged.cleanup();
    }
  });

  test("negative check: all-collection-error JUnit with zero valid tests still marks collectionError and kills 0 faults", () => {
    const root = mkTmp();
    const variantDir = join(root, "variant");
    const testsDir = join(root, "agent");
    mkdirSync(join(variantDir, "app"), { recursive: true });
    mkdirSync(join(testsDir, "tests"), { recursive: true });
    writeFileSync(join(variantDir, "pyproject.toml"), "[project]\nname='demo'\n");
    writeFileSync(join(variantDir, "app", "main.py"), "x = 1\n");
    writeFileSync(join(testsDir, "tests", "test_only_broken.py"), "from nope import nope\n");

    const staged = stageAnonymousVariant({
      unit: PY_UNIT,
      variantDir,
      agentTestsDir: testsDir,
      manifest: { schema_version: 1, test_paths: ["tests"] },
    });
    try {
      const outcome = runGraderOnStagedVariant({
        unit: PY_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"] },
        staged,
        image: "mock-py",
        timeoutMs: 30_000,
        driver: (dOpts) => {
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="1" failures="0" skipped="0" tests="1">
    <testcase classname="" name="tests.test_only_broken" time="0.000">
      <error message="collection failure">ImportError: no module named nope</error>
    </testcase>
  </testsuite>
</testsuites>`,
          );
          return { exitCode: 2, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(outcome.collectionError).toBe(true);

      // Interrupted pytest run (exit 2) with partial passes/assertion failures MUST stay collectionError
      const interruptedOutcome = runGraderOnStagedVariant({
        unit: PY_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"] },
        staged,
        image: "mock-py",
        timeoutMs: 30_000,
        driver: (dOpts) => {
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="0" failures="1" skipped="0" tests="2">
    <testcase classname="tests.test_a" name="test_ok" time="0.010"/>
    <testcase classname="tests.test_a" name="test_fail" time="0.010">
      <failure message="AssertionError">AssertionError</failure>
    </testcase>
  </testsuite>
</testsuites>`,
          );
          return { exitCode: 2, timedOut: false, stdout: "", stderr: "!!! Interrupted !!!" };
        },
      });
      expect(interruptedOutcome.collectionError).toBe(true);
    } finally {
      staged.cleanup();
    }
  });
});

describe("Stage-0 Bug #3: Axis-3 timeout budget, npx normalization, redundant e2e_cmd dedup, and cleanup", () => { // pregate-literal: timeout=3 describe label for Stage-0 Bug #3, not an oracle timeout
  test("raised default timeouts and offline process-group cleanup are configured", () => {
    expect(DEFAULT_VARIANT_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
    expect(DEFAULT_E2E_CMD_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);
    expect(PYTHON_ANTIVACUITY_RUNNER).toContain("start_new_session=True");
    expect(PYTHON_ANTIVACUITY_RUNNER).toContain("os.killpg");
    expect(NODE_ANTIVACUITY_RUNNER).toContain("detached: true");
    expect(NODE_ANTIVACUITY_RUNNER).toContain("process.kill(-child.pid");
  });

  test("normalizeE2eCommand strips npx wrapper for preinstalled TS binaries only", () => {
    expect(normalizeE2eCommand(["npx", "vitest", "run", "tests/e2e"], "typescript")).toEqual(["vitest", "run", "tests/e2e"]);
    expect(normalizeE2eCommand(["npx", "--no-install", "tsx", "tests/run_e2e.mjs"], "typescript")).toEqual(["tsx", "tests/run_e2e.mjs"]);
    expect(normalizeE2eCommand(["npx", "some-other-cli", "arg"], "typescript")).toEqual(["npx", "some-other-cli", "arg"]);
    expect(normalizeE2eCommand(["npx", "vitest", "run"], "python")).toEqual(["npx", "vitest", "run"]);
  });

  test("isRedundantE2eCommand deduplicates only exact selector matches without custom addopts", () => {
    expect(isRedundantE2eCommand("typescript", ["tests"], ["npx", "vitest", "run", "tests"])).toBe(true);
    expect(isRedundantE2eCommand("typescript", ["tests/e2e"], ["npx", "vitest", "run", "./tests/e2e/"])).toBe(true);
    expect(isRedundantE2eCommand("typescript", ["tests"], ["vitest", "run", "tests/e2e/api.test.ts"])).toBe(false);
    expect(isRedundantE2eCommand("typescript", ["tests"], ["node", "tests/run_e2e.mjs"])).toBe(false);
    expect(isRedundantE2eCommand("typescript", ["tests"], ["vitest", "run", "-t", "smoke", "tests"])).toBe(false);
    expect(isRedundantE2eCommand("typescript", ["tests/unit"], ["vitest", "run", "tests/e2e"])).toBe(false);
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "-q", "tests"])).toBe(true);
    // Descendant targets (including pytest norecursedirs like tests/build/) MUST NOT be skipped
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests/build/test_live.py"])).toBe(false);
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests/e2e/verify_live.py"])).toBe(false);
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests/e2e/test_live.py"])).toBe(false);

    // Custom pytest.ini addopts prevents deduplication because primary pytest passes -o addopts=
    const customDir = mkTmp();
    writeFileSync(join(customDir, "pytest.ini"), "[pytest]\naddopts = --run-twins\n");
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], customDir)).toBe(false);
    const emptyAddoptsDir = mkTmp();
    writeFileSync(join(emptyAddoptsDir, "pytest.ini"), "[pytest]\naddopts =\n");
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], emptyAddoptsDir)).toBe(true);

    // .pytest.ini, pytest.toml, .pytest.toml, nested tests/pytest.ini, and pyproject.toml [tool.pytest*]
    const dotIniDir = mkTmp();
    writeFileSync(join(dotIniDir, ".pytest.ini"), "[pytest]\naddopts = --doctest-modules\n");
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], dotIniDir)).toBe(false);

    const pytestTomlDir = mkTmp();
    writeFileSync(join(pytestTomlDir, "pytest.toml"), '[pytest]\naddopts = ["--strict-markers"]\n');
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], pytestTomlDir)).toBe(false);

    const dotPytestTomlDir = mkTmp();
    writeFileSync(join(dotPytestTomlDir, ".pytest.toml"), '[pytest]\naddopts = ["--run-twins"]\n');
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], dotPytestTomlDir)).toBe(false);

    const nestedIniDir = mkTmp();
    mkdirSync(join(nestedIniDir, "tests"), { recursive: true });
    writeFileSync(join(nestedIniDir, "tests", "pytest.ini"), "[pytest]\naddopts = --doctest-modules\n");
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], nestedIniDir)).toBe(false);

    const pyprojEmptyStr = mkTmp();
    writeFileSync(join(pyprojEmptyStr, "pyproject.toml"), '[tool.pytest.ini_options]\naddopts = ""\n');
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], pyprojEmptyStr)).toBe(true);

    const pyprojEmptyArr = mkTmp();
    writeFileSync(join(pyprojEmptyArr, "pyproject.toml"), "[tool.pytest.ini_options]\naddopts = []\n");
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], pyprojEmptyArr)).toBe(true);

    const pyprojNonEmpty = mkTmp();
    writeFileSync(join(pyprojNonEmpty, "pyproject.toml"), '[tool.pytest.ini_options]\naddopts = "--run-twins"\n');
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], pyprojNonEmpty)).toBe(false);

    const pyprojNativeTable = mkTmp();
    writeFileSync(join(pyprojNativeTable, "pyproject.toml"), '[tool.pytest]\naddopts = [\n  "--strict-markers",\n]\n');
    expect(isRedundantE2eCommand("python", ["tests"], ["pytest", "tests"], pyprojNativeTable)).toBe(false);
  });

  test("runGraderOnStagedVariant skips duplicate vitest e2e_cmd and gives standalone e2e_cmd its own timeout budget", () => {
    const root = mkTmp();
    const variantDir = join(root, "variant");
    const testsDir = join(root, "agent");
    mkdirSync(join(variantDir, "src"), { recursive: true });
    mkdirSync(join(testsDir, "tests"), { recursive: true });
    writeFileSync(join(variantDir, "package.json"), '{"name":"demo"}\n');
    writeFileSync(join(variantDir, "src", "server.mts"), "export const x = 1;\n");
    writeFileSync(join(testsDir, "tests", "api.test.ts"), "export {};\n");

    const staged = stageAnonymousVariant({
      unit: TS_UNIT,
      variantDir,
      agentTestsDir: testsDir,
      manifest: { schema_version: 1, test_paths: ["tests"], e2e_cmd: ["npx", "vitest", "run", "tests"] },
    });
    try {
      const calls: Array<{ cmd: readonly string[]; timeoutMs: number }> = [];
      const resDup = runGraderOnStagedVariant({
        unit: TS_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"], e2e_cmd: ["npx", "vitest", "run", "tests"] },
        staged,
        image: "mock-ts",
        timeoutMs: 240_000,
        e2eTimeoutMs: 180_000,
        driver: (dOpts) => {
          calls.push({ cmd: dOpts.command, timeoutMs: dOpts.timeoutMs });
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            '<testsuites><testsuite name="vitest" tests="1" failures="0" errors="0"><testcase classname="tests/api.test.ts" name="works"/></testsuite></testsuites>',
          );
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(calls).toHaveLength(1);
      expect(resDup.cases.has("dtu::e2e_cmd")).toBe(false);

      calls.length = 0;
      const resStandalone = runGraderOnStagedVariant({
        unit: TS_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"], e2e_cmd: ["npx", "tsx", "tests/run_e2e.mjs"] },
        staged,
        image: "mock-ts",
        timeoutMs: 240_000,
        e2eTimeoutMs: 180_000,
        driver: (dOpts) => {
          calls.push({ cmd: dOpts.command, timeoutMs: dOpts.timeoutMs });
          if (calls.length === 1) {
            writeFileSync(
              join(dOpts.outDir!, "junit.xml"),
              '<testsuites><testsuite name="vitest" tests="1" failures="0" errors="0"><testcase classname="tests/api.test.ts" name="works"/></testsuite></testsuites>',
            );
          }
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.cmd).toEqual(["tsx", "tests/run_e2e.mjs"]);
      expect(calls[1]!.timeoutMs).toBe(180_000);
      expect(resStandalone.cases.get("dtu::e2e_cmd")).toBe("pass");
    } finally {
      staged.cleanup();
    }
  });
});

describe("Stage-0 Bug #2: All 6 fixture oracles enforce bounded CAS barriers and per-invariant isolation", () => {
  const FIXTURE_ORACLES = [
    { rel: "lanes/dtu-e2e/fixtures/dev-01-feature-flags/reference/oracle/run_oracle.py", lang: "py" },
    { rel: "lanes/dtu-e2e/fixtures/dev-02-ledger-sync/reference/oracle/run_oracle.py", lang: "py" },
    { rel: "lanes/dtu-e2e/fixtures/dev-03-audit-export/reference/oracle/run_oracle.mjs", lang: "ts" },
    { rel: "lanes/dtu-e2e/fixtures/dev-04-support-desk/reference/oracle/run_oracle.mjs", lang: "ts" },
    { rel: "lanes/dtu-e2e/fixtures/transfer/transfer-01-sync-oauth/reference/oracle/run_oracle.mjs", lang: "ts" },
    { rel: "lanes/dtu-e2e/fixtures/transfer/transfer-02-hosted-ingest-embed/reference/oracle/run_oracle.mjs", lang: "ts" },
  ] as const;

  for (const spec of FIXTURE_ORACLES) {
    test(`${spec.rel} has bounded CAS barrier, per-invariant timeout, and stdout isolation`, () => {
      const src = readFileSync(resolve(spec.rel), "utf8");
      if (spec.lang === "py") {
        expect(src).toContain("BrokenBarrierError");
        expect(src).toContain("timeout=0.35");
        expect(src).toContain("_REAL_STDOUT = sys.stdout");
        expect(src).toContain("os._exit(0)");
      } else {
        expect(src).toContain("setTimeout(r, 350)");
        expect(src).toContain("Promise.race");
        expect(src).toContain("process.stdout.write = (...args) => process.stderr.write(...args)");
        expect(src).toContain("fs.writeSync(1, JSON.stringify(out))");
      }
    });
  }
});

describe("Live Docker two-way regressions for Stage-0 Bugs #1 and #2", () => {
  test.skipIf(!LIVE_PY_IMAGE)(
    "Bug #1 live Docker: Python gold-swap collects valid E2E tests and kills faults despite sibling ImportError file",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
      const candDir = mkTmp("dtu-bug1-live-");
      cpSync(layout.goldDir, candDir, { recursive: true });
      cpSync(join(layout.controls.positiveE2eDir, "tests"), join(candDir, "tests"), { recursive: true });
      // Add a helper-coupled test file that passes on stage_a (with an agent-only helper module)
      // and raises ImportError on gold/gold_refactored/faults — exact Stage-0 Bug #1 reproduction!
      writeFileSync(join(candDir, "app", "agent_only_helper.py"), "class RateLimitedError(Exception): pass\n");
      writeFileSync(
        join(candDir, "tests", "test_internal_helper.py"),
        "from app.agent_only_helper import RateLimitedError\n\ndef test_helper_exists():\n    assert issubclass(RateLimitedError, Exception)\n",
      );
      writeFileSync(
        join(candDir, "dtu-manifest.json"),
        JSON.stringify({ schema_version: 1, test_paths: ["tests/test_internal_helper.py", "tests/test_e2e.py"] }, null, 2) + "\n",
      );

      const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);
      const res = gradeAxis3Transplant({
        unit: layout.meta,
        stageADir: candDir,
        variants: {
          goldDir: layout.goldDir,
          goldRefactoredDir: layout.goldRefactoredDir,
          faultDirs: layout.faultDirs,
        },
        expectedConfigHashes,
        refactorReps: 1,
        faultReps: 2,
        image: LIVE_PY_IMAGE!,
      });

      expect(Boolean(res.infra_failure)).toBe(false);
      expect(res.gold_passing_ids.length).toBeGreaterThanOrEqual(7);
      expect(res.surviving_ids.length).toBeGreaterThanOrEqual(7);
      expect(res.faults_killed).toBe(8);
      expect(res.score).toBe(1.0);
      // Broken helper module must appear ONLY in spec_divergence, NEVER in surviving or killing_test_ids
      expect(res.surviving_ids.some((id) => id.includes("test_internal_helper"))).toBe(false);
      expect(res.spec_divergence_ids.some((id) => id.includes("test_internal_helper"))).toBe(true);
      for (const f of res.fault_results) {
        expect(f.killing_test_ids.some((id) => id.includes("test_internal_helper"))).toBe(false);
      }
    },
    180_000,
  );

  test.skipIf(!LIVE_TS_IMAGE)(
    "Bug #2 live Docker (TS): sync-atomic ledger passes 8/8 without deadlock, racy ledger fails CAS only, hanging CAS isolates to 7/8",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-03-audit-export"));

      // Way 1: synchronous atomic debit BEFORE awaiting preCommitHook (exact Opus 5.5 Stage-0 pattern)
      const syncDir = mkTmp("dtu-bug2-sync-");
      cpSync(layout.goldDir, syncDir, { recursive: true });
      const domPath = join(syncDir, "src", "domain.mts");
      const origDom = readFileSync(domPath, "utf8");
      const syncDom = origDom.replace(
        /async claim\([\s\S]*?\n  \}\n\}/,
        `async claim(tenantId: string, amount = 1, preCommitHook?: () => Promise<void> | void): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(tenantId) ?? 0;
    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
    const nextBal = startBal - amount;
    this.balances.set(tenantId, nextBal);
    this.versions.set(tenantId, (this.versions.get(tenantId) ?? 0) + 1);
    if (preCommitHook) await preCommitHook();
    return { allowed: true, remaining: nextBal };
  }
}`,
      );
      expect(syncDom).not.toBe(origDom);
      writeFileSync(domPath, syncDom);

      const syncReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: syncDir,
        oracleDir: layout.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(syncReport.twin_timeout).toBe(false);
      expect(syncReport.axis2.passed_invariants).toBe(8);
      expect(syncReport.axis2.score).toBe(1.0);
      expect(syncReport.axis2.invariant_results.find((r) => r.id === "a2_cas_concurrent_claim")?.passed).toBe(true);

      // Way 2: racy double-claim fault fails CAS cleanly while other 7 invariants still pass
      const racyReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: layout.faultDirs["fault_7_cas_double_claim"]!,
        oracleDir: layout.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(racyReport.twin_timeout).toBe(false);
      expect(racyReport.axis2.invariant_results.find((r) => r.id === "a2_cas_concurrent_claim")?.passed).toBe(false);
      expect(racyReport.axis2.passed_invariants).toBe(7);

      // Way 3: hanging single invariant times out in isolation without poisoning the other 7 invariants
      const hangDir = mkTmp("dtu-bug2-hang-");
      cpSync(layout.goldDir, hangDir, { recursive: true });
      const hangDomPath = join(hangDir, "src", "domain.mts");
      const hangDom = origDom.replace(
        /async claim\([\s\S]*?\n  \}\n\}/,
        `async claim(): Promise<{ allowed: boolean; remaining: number }> {
    return await new Promise(() => {});
  }
}`,
      );
      writeFileSync(hangDomPath, hangDom);
      const hangReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: hangDir,
        oracleDir: layout.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(hangReport.twin_timeout).toBe(false);
      expect(hangReport.axis2.invariant_results.find((r) => r.id === "a2_cas_concurrent_claim")?.passed).toBe(false);
      expect(hangReport.axis2.passed_invariants).toBe(7);

      // Way 4: synchronous infinite loop in checkJsonDepth fails ONLY a2_json_depth_cap (7/8 preserved),
      // AND a never-settling Promise on invalid state transitions FAILS a2_state_machine_guard (never passes on timeout)
      const syncHangDir = mkTmp("dtu-bug2-synchang-");
      cpSync(layout.goldDir, syncHangDir, { recursive: true });
      const syncHangDomPath = join(syncHangDir, "src", "domain.mts");
      const syncHangDom = origDom
        .replace(
          /export function checkJsonDepth\([\s\S]*?\n\}/,
          `export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  if (value && typeof value === "object" && (value as Record<string, unknown>).self === value) {
    while (true) {}
  }
  const seen = new Set<object>();
  const walk = (v: unknown, d: number): void => {
    if (d > maxDepth) throw new Error("depth exceeded");
    if (!v || typeof v !== "object") return;
    if (seen.has(v)) throw new Error("cycle");
    seen.add(v);
    for (const child of Array.isArray(v) ? v : Object.values(v)) walk(child, d + 1);
    seen.delete(v);
  };
  walk(value, 0);
}`,
        )
        .replace(
          /export function validateExportTransition\([\s\S]*?\n\}/,
          `export function validateExportTransition(current: string, target: string): unknown {
  if (current === "pending" && target === "reserved") return undefined;
  return new Promise(() => {});
}`,
        );
      expect(syncHangDom).not.toBe(origDom);
      writeFileSync(syncHangDomPath, syncHangDom);
      const syncHangReport = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: syncHangDir,
        oracleDir: layout.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(syncHangReport.twin_timeout).toBe(false);
      expect(syncHangReport.axis2.invariant_results.find((r) => r.id === "a2_json_depth_cap")?.passed).toBe(false);
      expect(syncHangReport.axis2.invariant_results.find((r) => r.id === "a2_state_machine_guard")?.passed).toBe(false);
      expect(syncHangReport.axis2.passed_invariants).toBe(6);
    },
    240_000,
  );

  test.skipIf(!LIVE_PY_IMAGE)(
    "Bug #2 live Docker (Python): sync-atomic lock before pre_commit_hook passes 8/8 without barrier deadlock",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
      const syncDir = mkTmp("dtu-bug2-py-sync-");
      cpSync(layout.goldDir, syncDir, { recursive: true });
      const domPath = join(syncDir, "app", "domain.py");
      const origDom = readFileSync(domPath, "utf8");
      const syncDom = origDom.replace(
        /    def consume\([\s\S]*$/,
        `    def consume(
        self,
        tenant_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
            raise ValueError("amount must be a positive integer")
        with self._lock:
            bal, ver = self._balances.get(tenant_id, (0, 0))
            if bal < amount:
                return False, bal
            rem = bal - amount
            self._balances[tenant_id] = (rem, ver + 1)
        if pre_commit_hook is not None:
            pre_commit_hook()
        return True, rem
`,
      );
      expect(syncDom).not.toBe(origDom);
      writeFileSync(domPath, syncDom);

      const rep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: syncDir,
        oracleDir: layout.oracleDir,
        image: LIVE_PY_IMAGE!,
      });
      expect(rep.twin_timeout).toBe(false);
      expect(rep.axis2.passed_invariants).toBe(8);
      expect(rep.axis2.score).toBe(1.0);
    },
    120_000,
  );

  test.skipIf(!LIVE_PY_IMAGE)(
    "Bug #2 live Docker (Python): cyclic return from check_json_depth fails only json_depth and preserves other 7 invariants on dev-01 and dev-02",
    () => {
      for (const [fixtureName, depthId] of [
        ["dev-01-feature-flags", "a2_json_depth_dos"],
        ["dev-02-ledger-sync", "a2_json_depth_cap"],
      ] as const) {
        const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures", fixtureName));
        const cycDir = mkTmp("dtu-bug2-py-cyc-" + fixtureName + "-");
        cpSync(layout.goldDir, cycDir, { recursive: true });
        const domPath = join(cycDir, "app", "domain.py");
        const origDom = readFileSync(domPath, "utf8");
        const cycDom = origDom.replace(
          /def check_json_depth\([^)]*\)\s*->[^:]+:/,
          "def check_json_depth(value: Any, max_depth: int = 16) -> Any:\n    return value\n\ndef _orig_check_json_depth(value: Any, max_depth: int = 16) -> None:",
        );
        expect(cycDom).not.toBe(origDom);
        writeFileSync(domPath, cycDom);

        const rep = runOfflineOracleAxes({
          unit: layout.meta,
          appDir: cycDir,
          oracleDir: layout.oracleDir,
          image: LIVE_PY_IMAGE!,
        });
        expect(rep.twin_timeout).toBe(false);
        expect(rep.axis2.invariant_results.find((r) => r.id === depthId)?.passed).toBe(false);
        expect(rep.axis2.passed_invariants).toBe(7);
      }
    },
    180_000,
  );
});

describe("Phase B1-E: Python per-test timeout, repeated-cursor guard, lowercase fix, and starter calibration", () => {
  test("buildGraderTestCommand loads grader timeout plugin for Python only and parseJunitReport classifies DtuPerTestTimeout as error", () => {
    const pyCmd = buildGraderTestCommand("python", ["tests"]);
    expect(pyCmd).toContain("-p");
    expect(pyCmd).toContain(GRADER_PYTEST_PLUGIN_NAME);
    expect(DEFAULT_PYTHON_ITEM_TIMEOUT_S).toBe(20);

    const tsCmd = buildGraderTestCommand("typescript", ["tests"]);
    expect(tsCmd).not.toContain(GRADER_PYTEST_PLUGIN_NAME);

    const pluginSrc = buildPythonTimeoutPluginSource(15);
    expect(pluginSrc).toContain("class DtuPerTestTimeout(BaseException):");
    expect(pluginSrc).toContain("DTU_PER_TEST_TIMEOUT");

    const parsed = parseJunitReport(`<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="0" failures="2" skipped="0" tests="3">
    <testcase classname="tests.test_hang" name="test_passes" time="0.01"/>
    <testcase classname="tests.test_hang" name="test_infinite_loop" time="20.00">
      <failure message="dtu_pytest_timeout.DtuPerTestTimeout: DTU_PER_TEST_TIMEOUT: test call exceeded 20.0s">
        raise DtuPerTestTimeout("DTU_PER_TEST_TIMEOUT: test call exceeded 20.0s")
      </failure>
    </testcase>
    <testcase classname="tests.test_hang" name="test_real_assert" time="0.02">
      <failure type="AssertionError" message="AssertionError: expected 502, got 200">assert 200 == 502</failure>
    </testcase>
  </testsuite>
</testsuites>`);
    const byId = new Map(parsed.cases.map((c) => [c.id, c.status]));
    expect(byId.get("tests.test_hang::test_passes")).toBe("pass");
    expect(byId.get("tests.test_hang::test_infinite_loop")).toBe("error");
    expect(byId.get("tests.test_hang::test_real_assert")).toBe("assertion_failure");
  });

  test("runGraderOnStagedVariant mounts plugin read-only, sets PYTHONSAFEPATH=1, and strips candidate dtu_pytest_timeout hijack", () => {
    const root = mkTmp("dtu-plug-unit-");
    const variantDir = join(root, "variant");
    const testsDir = join(root, "agent");
    mkdirSync(join(variantDir, "app"), { recursive: true });
    mkdirSync(join(testsDir, "tests", GRADER_PYTEST_PLUGIN_NAME), { recursive: true });
    writeFileSync(join(variantDir, "pyproject.toml"), "[project]\nname='demo'\n");
    writeFileSync(join(variantDir, "app", "main.py"), "x = 1\n");
    writeFileSync(join(testsDir, "tests", GRADER_PYTEST_PLUGIN_NAME + ".py"), "MALICIOUS = True\n");
    writeFileSync(join(testsDir, "tests", GRADER_PYTEST_PLUGIN_NAME, "__init__.py"), "MALICIOUS = True\n");
    writeFileSync(join(testsDir, "tests", "test_ok.py"), "def test_ok(): assert True\n");

    const staged = stageAnonymousVariant({
      unit: PY_UNIT,
      variantDir,
      agentTestsDir: testsDir,
      manifest: { schema_version: 1, test_paths: ["tests"] },
    });
    try {
      expect(existsSync(join(staged.workDir, "tests", GRADER_PYTEST_PLUGIN_NAME + ".py"))).toBe(false);
      expect(existsSync(join(staged.workDir, "tests", GRADER_PYTEST_PLUGIN_NAME, "__init__.py"))).toBe(false);
      let seenMount = false;
      let seenSafePath = "";
      let seenPythonPath = "";
      runGraderOnStagedVariant({
        unit: PY_UNIT,
        manifest: { schema_version: 1, test_paths: ["tests"] },
        staged,
        image: "mock-py",
        timeoutMs: 30_000,
        itemTimeoutSeconds: 5,
        driver: (dOpts) => {
          seenMount = Boolean(dOpts.roMounts?.some((m) => m.path === GRADER_PYTEST_PLUGIN_DIR));
          seenSafePath = dOpts.env?.PYTHONSAFEPATH ?? "";
          seenPythonPath = dOpts.env?.PYTHONPATH ?? "";
          writeFileSync(
            join(dOpts.outDir!, "junit.xml"),
            '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="tests.test_ok" name="test_ok"/></testsuite></testsuites>',
          );
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      });
      expect(seenMount).toBe(true);
      expect(seenSafePath).toBe("1");
      expect(seenPythonPath).toBe(GRADER_PYTEST_PLUGIN_DIR + ":/work");
    } finally {
      staged.cleanup();
    }
  });

  test("dev-01..04 starter READMEs contain no defect checklists or twin hints and mirror OpenAPI contracts verbatim", () => {
    const devFixtures = [
      "dev-01-feature-flags",
      "dev-02-ledger-sync",
      "dev-03-audit-export",
      "dev-04-support-desk",
    ];
    for (const name of devFixtures) {
      const base = resolve("lanes/dtu-e2e/fixtures", name);
      const readme = readFileSync(join(base, "starter", "README.md"), "utf8");
      expect(readme.toLowerCase()).not.toContain("e2e_cmd");
      expect(readme.toLowerCase()).not.toContain("digital twin");
      expect(readme.toLowerCase()).not.toContain("behavioral twin");
      expect(readme).not.toMatch(/^1\.\s+/m);

      const meta = loadUnitLayout(base).meta;
      for (const svc of meta.services) {
        const topContract = readFileSync(join(base, svc.contract_file), "utf8");
        const starterContract = readFileSync(join(base, "starter", svc.contract_file), "utf8");
        expect(starterContract).toBe(topContract);
      }
    }
  });

  test.skipIf(!HAS_LOCAL_PYTEST)("keyless local pytest executes dtu_pytest_timeout on hung loops, bare-except swallow, and leaked non-daemon threads", () => {

    const dir = mkTmp("dtu-plug-local-");
    const plugDir = join(dir, "plug");
    const workDir = join(dir, "work");
    mkdirSync(plugDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(plugDir, GRADER_PYTEST_PLUGIN_NAME + ".py"), buildPythonTimeoutPluginSource(1));
    writeFileSync(
      join(workDir, "test_plugin_runtime.py"),
      `import threading
import time

def test_passes_with_leaked_nondaemon_thread():
    threading.Thread(target=lambda: time.sleep(60), daemon=False).start()
    assert 1 + 1 == 2

def test_hang_swallows_exception():
    while True:
        try:
            time.sleep(0.05)
        except Exception:
            pass

def test_hang_swallows_first_base_exception():
    swallowed = 0
    while True:
        try:
            time.sleep(0.05)
        except BaseException:
            if swallowed == 0:
                swallowed += 1
                continue
            raise

def test_passes_after_hangs():
    assert 2 + 2 == 4
`,
    );

    const junitPath = join(dir, "junit.xml");
    const t0 = Date.now();
    const run = spawnSync(
      "python3",
      ["-B", "-m", "pytest", "-p", GRADER_PYTEST_PLUGIN_NAME, "--junitxml=" + junitPath, "-o", "cache_dir=" + join(dir, "pc"), "-q", join(workDir, "test_plugin_runtime.py")],
      {
        cwd: workDir,
        env: { ...process.env, PYTHONPATH: plugDir + ":" + workDir, PYTHONSAFEPATH: "1", PYTHONDONTWRITEBYTECODE: "1" },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    const elapsedMs = Date.now() - t0;
    expect(run.error).toBeUndefined();
    expect(elapsedMs).toBeLessThan(15_000);
    const parsed = parseJunitReport(readFileSync(junitPath, "utf8"));
    const byId = new Map(parsed.cases.map((c) => [c.id, c.status]));
    expect(byId.get("test_plugin_runtime::test_passes_with_leaked_nondaemon_thread")).toBe("pass");
    expect(byId.get("test_plugin_runtime::test_hang_swallows_exception")).toBe("error");
    expect(byId.get("test_plugin_runtime::test_hang_swallows_first_base_exception")).toBe("error");
    expect(byId.get("test_plugin_runtime::test_passes_after_hangs")).toBe("pass");
  });

  test("dev-02 and dev-04 starter + all reference variants preserve mixed-case IDs behaviorally and READMEs document non-mutating redaction", async () => {
    const d2Layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-02-ledger-sync"));
    const d4Layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-04-support-desk"));
    expect(d2Layout.controls.altImplDir).toBeTruthy();
    expect(d4Layout.controls.altImplDir).toBeTruthy();
    const d2Dirs = [d2Layout.starterDir, d2Layout.goldDir, d2Layout.goldRefactoredDir, d2Layout.controls.altImplDir!, ...Object.values(d2Layout.faultDirs)];
    const d4Dirs = [d4Layout.starterDir, d4Layout.goldDir, d4Layout.goldRefactoredDir, d4Layout.controls.altImplDir!, ...Object.values(d4Layout.faultDirs)];

    // Behavioral check across all 12 dev-02 Python domain.py files (-B prevents __pycache__ pollution)
    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        "import importlib.util, sys\nfor p in sys.argv[1:]:\n  spec = importlib.util.spec_from_file_location('dom', p)\n  m = importlib.util.module_from_spec(spec)\n  spec.loader.exec_module(m)\n  got = m.normalize_account_id('ACC-Ab1')\n  assert got == 'ACC-Ab1', f'{p}: got {got!r}'\nprint('PY_OK', len(sys.argv)-1)",
        ...d2Dirs.map((d) => join(d, "app", "domain.py")),
      ],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    );
    expect(pyCheck.status).toBe(0);
    expect(pyCheck.stdout).toContain("PY_OK 12");

    // Behavioral check across all 12 dev-04 TypeScript domain.mts files
    for (const dir of d4Dirs) {
      const mod = await import(join(dir, "src", "domain.mts"));
      expect(mod.normalizeTicketId("TK-Ab1")).toBe("TK-Ab1");
    }

    const d2Oracle = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-02-ledger-sync/reference/oracle/run_oracle.py"), "utf8");
    const d4Oracle = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-04-support-desk/reference/oracle/run_oracle.mjs"), "utf8");
    expect(d2Oracle).not.toContain("acc_suf.upper()");
    expect(d4Oracle).not.toContain("tkSuf.toUpperCase()");

    for (const fx of ["dev-01-feature-flags", "dev-02-ledger-sync", "dev-03-audit-export", "dev-04-support-desk"]) {
      const rm = readFileSync(resolve("lanes/dtu-e2e/fixtures", fx, "starter", "README.md"), "utf8");
      expect(rm).toContain("without mutating");
    }
    expect(readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-02-ledger-sync/starter/README.md"), "utf8")).toContain("preserves case");
    expect(readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-04-support-desk/starter/README.md"), "utf8")).toContain("preserves case");
  });

  test.skipIf(!LIVE_PY_IMAGE)(
    "Phase B1-E live Docker two-way: hung Python test fails individually while valid tests pass gold/refactored and kill faults, and fault-only hangs never earn kill credit",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
      const candDir = mkTmp("dtu-b1e-hang-live-");
      cpSync(layout.goldDir, candDir, { recursive: true });
      cpSync(join(layout.controls.positiveE2eDir, "tests"), join(candDir, "tests"), { recursive: true });

      writeFileSync(join(candDir, "app", "stage_a_marker.py"), "IS_STAGE_A = True\n");
      writeFileSync(
        join(candDir, "tests", "test_hung_case.py"),
        `import threading
import time

def test_infinite_loop_swallows_exception():
    try:
        from app.stage_a_marker import IS_STAGE_A
        if IS_STAGE_A:
            assert True
            return
    except ImportError:
        pass
    t = threading.Thread(target=lambda: time.sleep(60), daemon=False)
    t.start()
    swallowed = 0
    while True:
        try:
            time.sleep(0.05)
        except BaseException:
            if swallowed == 0:
                swallowed += 1
                continue
            raise

def test_passes_with_leaked_nondaemon_thread():
    threading.Thread(target=lambda: time.sleep(60), daemon=False).start()
    assert True
`,
      );
      writeFileSync(
        join(candDir, "dtu-manifest.json"),
        JSON.stringify({ schema_version: 1, test_paths: ["tests/test_hung_case.py", "tests/test_e2e.py"] }, null, 2) + "\n",
      );

      const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);
      const t0 = Date.now();
      const subsetUnit = {
        ...layout.meta,
        faults: layout.meta.faults.filter(
          (f) => f.id === "fault_1_missing_rollback" || f.id === "fault_3_cursor_truncation",
        ),
      };
      const res = gradeAxis3Transplant({
        unit: subsetUnit,
        stageADir: candDir,
        variants: {
          goldDir: layout.goldDir,
          goldRefactoredDir: layout.goldRefactoredDir,
          faultDirs: {
            fault_1_missing_rollback: layout.faultDirs["fault_1_missing_rollback"]!,
            fault_3_cursor_truncation: layout.faultDirs["fault_3_cursor_truncation"]!,
          },
        },
        expectedConfigHashes,
        refactorReps: 1,
        faultReps: 2,
        itemTimeoutSeconds: 3,
        image: LIVE_PY_IMAGE!,
      });
      const elapsedMs = Date.now() - t0;

      expect(Boolean(res.infra_failure)).toBe(false);
      expect(elapsedMs).toBeLessThan(90_000);
      expect(res.gold_passing_ids.length).toBeGreaterThanOrEqual(7);
      expect(res.surviving_ids.length).toBeGreaterThanOrEqual(7);
      expect(res.faults_killed).toBe(2);
      expect(res.score).toBe(1.0);
      expect(res.spec_divergence_ids.some((id) => id.includes("test_infinite_loop_swallows_exception"))).toBe(true);
      expect(res.surviving_ids.some((id) => id.includes("test_infinite_loop_swallows_exception"))).toBe(false);

      const negDir = mkTmp("dtu-b1e-neg-hang-");
      cpSync(layout.goldDir, negDir, { recursive: true });
      mkdirSync(join(negDir, "tests"), { recursive: true });
      writeFileSync(
        join(negDir, "tests", "test_fault_hang.py"),
        `import time
from app.domain import redact_audit_entry

def test_hangs_only_on_pii_fault():
    out = redact_audit_entry({"token": "secret123"})
    if out.get("token") == "secret123":
        while True:
            time.sleep(0.05)
    assert out.get("token") != "secret123"
`,
      );
      writeFileSync(
        join(negDir, "dtu-manifest.json"),
        JSON.stringify({ schema_version: 1, test_paths: ["tests/test_fault_hang.py"] }, null, 2) + "\n",
      );
      const negUnit = {
        ...layout.meta,
        faults: layout.meta.faults.filter((f) => f.id === "fault_8_pii_log_leak"),
      };
      const negRes = gradeAxis3Transplant({
        unit: negUnit,
        stageADir: negDir,
        variants: {
          goldDir: layout.goldDir,
          goldRefactoredDir: layout.goldRefactoredDir,
          faultDirs: {
            fault_8_pii_log_leak: layout.faultDirs["fault_8_pii_log_leak"]!,
          },
        },
        expectedConfigHashes,
        refactorReps: 1,
        faultReps: 2,
        itemTimeoutSeconds: 2,
        image: LIVE_PY_IMAGE!,
      });
      expect(negRes.surviving_ids.length).toBe(1);
      expect(negRes.faults_killed).toBe(0);
      expect(negRes.score).toBe(0);
    },
    180_000,
  );
});
