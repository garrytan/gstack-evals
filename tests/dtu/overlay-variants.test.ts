import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  admitDtuUnit,
  DTU_OVERLAY_DELETES_FILE,
  DtuError,
  gradeAxis3Transplant,
  hashLockedConfigs,
  materializeVariantTree,
  parseDtuUnitMeta,
  computeAxis3FromRuns,
  runAndGradeStageB,
  runOfflineOracleAxes,
  sameRegularDir,
  stageAnonymousVariant,
  type DtuContainerDriver,
  type DtuTwoContainerOracleDriver,
  type DtuUnitMeta,
} from "../../src/scoring/dtu/index.ts";
import type { ReasonCode } from "../../src/errors/codes.ts";

const tmpDirs: string[] = [];
const mkTmp = (prefix = "dtu-overlay-test-"): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function makeUnitMeta(overrides: Partial<DtuUnitMeta> = {}): DtuUnitMeta {
  return {
    schema_version: 1,
    id: "unit-overlay-synth",
    cluster: "overlay-synth",
    domain: "payments",
    language: "python",
    stratum: "greenfield",
    app_entry: ["uvicorn", "app.main:app"],
    health_path: "/health",
    services: [
      {
        name: "ledger",
        env_var: "DTU_LEDGER_BASE_URL",
        provenance: "official-openapi-v3",
        contract_file: "contracts/ledger.json",
      },
    ],
    production_paths: ["app"],
    config_lock_paths: ["pyproject.toml"],
    test_roots: ["tests"],
    variant_layout: "overlay",
    faults: Array.from({ length: 8 }, (_, i) => ({
      id: "fault_" + (i + 1),
      category: i < 4 ? "cross-service" : "local-invariant",
      defect_kind: i % 2 === 0 ? "semantic" : "shape",
      description: "planted fault " + (i + 1),
    })),
    ...overrides,
  };
}

function expectDtuErrorCode(fn: () => unknown, expectedCode: ReasonCode, messagePattern?: RegExp): DtuError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DtuError);
    expect((err as DtuError).code).toBe(expectedCode);
    if (messagePattern) {
      expect((err as DtuError).message).toMatch(messagePattern);
    }
    return err as DtuError;
  }
  throw new Error("Expected DtuError(" + expectedCode + ") to be thrown, but call succeeded");
}

function buildMinimalStarter(root: string): { starterDir: string; expectedHashes: Record<string, string> } {
  const starterDir = join(root, "starter");
  writeFiles(starterDir, {
    "pyproject.toml": '[project]\nname = "overlay-demo"\nversion = "0.1.0"\n',
    "app/__init__.py": "",
    "app/main.py": 'MODE = "starter"\n',
    "app/legacy_transport.py": 'TRANSPORT = "legacy"\n',
    "app/untouched.py": 'KEEP = "from-starter"\n',
    "app/sub/deep.py": 'DEEP = "starter"\n',
    "tests/test_smoke.py": "def test_smoke():\n    assert True\n",
    "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_smoke.py"] }) + "\n",
  });
  const expectedHashes = hashLockedConfigs(starterDir, ["pyproject.toml"]);
  return { starterDir, expectedHashes };
}

describe("parseDtuUnitMeta variant_layout validation", () => {
  test("accepts omitted, full, and overlay variant_layout and rejects invalid values", () => {
    const base = makeUnitMeta();
    const { variant_layout: _drop, ...withoutLayout } = base;

    const omitted = parseDtuUnitMeta(withoutLayout);
    expect(omitted.variant_layout).toBeUndefined();

    const full = parseDtuUnitMeta({ ...withoutLayout, variant_layout: "full" });
    expect(full.variant_layout).toBe("full");

    const overlay = parseDtuUnitMeta({ ...withoutLayout, variant_layout: "overlay" });
    expect(overlay.variant_layout).toBe("overlay");

    for (const bad of ["delta", "", "OVERLAY", 42, null, true]) {
      expectDtuErrorCode(() => parseDtuUnitMeta({ ...withoutLayout, variant_layout: bad }), "E_DTU_MANIFEST");
    }
  });
});

describe("materializeVariantTree overlay operations and security enforcement", () => {
  test("adds, modifies, preserves untouched files, deletes via .dtu-overlay-deletes.json, and cleans up", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    const unit = makeUnitMeta();
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    const variantDir = join(root, "variant_refactored");
    writeFiles(variantDir, {
      "app/main.py": 'MODE = "gold_refactored"\n',
      "app/new_pipeline.py": 'PIPELINE = "v2"\n',
      "app/sub/deep.py": 'DEEP = "recreated"\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py", "app/sub/deep.py"]),
    });

    const mat = materializeVariantTree({
      unit,
      variantDir,
      starterDir,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(mat.materialized).toBe(true);
      expect(existsSync(mat.dir)).toBe(true);
      expect(readFileSync(join(mat.dir, "app/main.py"), "utf8")).toBe('MODE = "gold_refactored"\n');
      expect(readFileSync(join(mat.dir, "app/new_pipeline.py"), "utf8")).toBe('PIPELINE = "v2"\n');
      expect(readFileSync(join(mat.dir, "app/untouched.py"), "utf8")).toBe('KEEP = "from-starter"\n');
      expect(readFileSync(join(mat.dir, "app/sub/deep.py"), "utf8")).toBe('DEEP = "recreated"\n');
      expect(existsSync(join(mat.dir, "app/legacy_transport.py"))).toBe(false);
      expect(existsSync(join(mat.dir, DTU_OVERLAY_DELETES_FILE))).toBe(false);
      expect(existsSync(join(mat.dir, "tests/test_smoke.py"))).toBe(false);
      expect(readFileSync(join(mat.dir, "pyproject.toml"), "utf8")).toContain('name = "overlay-demo"');
    } finally {
      mat.cleanup();
    }

    expect(existsSync(mat.dir)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("supports nested production_paths and single-file production_paths", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "package.json": '{"name":"nested"}\n',
      "packages/sdk/src/index.ts": 'export const v = "starter";\n',
      "packages/sdk/src/old.ts": "export const old = 1;\n",
      "entry.ts": 'export const entry = "starter";\n',
    });
    const unit = makeUnitMeta({
      language: "typescript",
      production_paths: ["packages/sdk/src", "entry.ts"],
      config_lock_paths: ["package.json"],
    });
    const expectedHashes = hashLockedConfigs(starterDir, unit.config_lock_paths);

    const variantDir = join(root, "variant");
    writeFiles(variantDir, {
      "packages/sdk/src/index.ts": 'export const v = "gold";\n',
      "packages/sdk/src/added.ts": "export const added = 2;\n",
      "entry.ts": 'export const entry = "gold";\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["packages/sdk/src/old.ts"]),
    });

    const mat = materializeVariantTree({
      unit,
      variantDir,
      starterDir,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(mat.dir, "packages/sdk/src/index.ts"), "utf8")).toBe('export const v = "gold";\n');
      expect(readFileSync(join(mat.dir, "packages/sdk/src/added.ts"), "utf8")).toBe("export const added = 2;\n");
      expect(existsSync(join(mat.dir, "packages/sdk/src/old.ts"))).toBe(false);
      expect(readFileSync(join(mat.dir, "entry.ts"), "utf8")).toBe('export const entry = "gold";\n');
    } finally {
      mat.cleanup();
    }
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("rejects .dtu-overlay-deletes.json traversal, escapes, config-lock deletes, directory deletes, and symlinks with zero temp leaks", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta({
      production_paths: ["app"],
      config_lock_paths: ["pyproject.toml", "app/locked.json"],
    });
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "pyproject.toml": '[project]\nname = "sec"\n',
      "app/locked.json": '{"lock":1}\n',
      "app/main.py": "x = 1\n",
      "app/sub/child.py": "y = 2\n",
      "tests/test_a.py": "def test_a(): pass\n",
    });

    const badDeleteCases: Array<[string, string]> = [
      ["parent_traversal", JSON.stringify(["../outside.txt"])],
      ["nested_traversal_to_lock", JSON.stringify(["app/../pyproject.toml"])],
      ["internal_dotdot", JSON.stringify(["app/../app/main.py"])],
      ["absolute_path", JSON.stringify(["/etc/passwd"])],
      ["backslash_path", JSON.stringify(["app\\main.py"])],
      ["outside_production_paths", JSON.stringify(["tests/test_a.py"])],
      ["top_level_config_lock", JSON.stringify(["pyproject.toml"])],
      ["nested_config_lock", JSON.stringify(["app/locked.json"])],
      ["directory_target", JSON.stringify(["app/sub"])],
      ["root_prod_dir_target", JSON.stringify(["app"])],
      ["non_array_json", JSON.stringify({ deletes: ["app/main.py"] })],
      ["invalid_json", "{not valid json"],
      ["empty_entry", JSON.stringify([""])],
    ];

    for (const [label, payload] of badDeleteCases) {
      const vDir = join(root, "bad-del-" + label);
      writeFiles(vDir, { [DTU_OVERLAY_DELETES_FILE]: payload });
      expectDtuErrorCode(
        () => materializeVariantTree({ unit, variantDir: vDir, starterDir, scratchBase: scratch }),
        "E_DTU_TRANSPLANT",
      );
      expect(readdirSync(scratch)).toEqual([]);
    }

    // Symlink .dtu-overlay-deletes.json must be rejected
    const symDelDir = join(root, "bad-del-symlink");
    mkdirSync(symDelDir, { recursive: true });
    const extJson = join(root, "ext.json");
    writeFileSync(extJson, JSON.stringify(["app/main.py"]));
    symlinkSync(extJson, join(symDelDir, DTU_OVERLAY_DELETES_FILE));
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: symDelDir, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("rejects config-lock overwrites, files outside production_paths, symlinks, forbidden hooks, collisions, and missing starterDir with zero temp leaks", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta({
      production_paths: ["app"],
      config_lock_paths: ["pyproject.toml", "app/locked.json"],
    });
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "pyproject.toml": '[project]\nname = "sec"\n',
      "app/locked.json": '{"lock":1}\n',
      "app/main.py": "x = 1\n",
      "app/sub/child.py": "y = 2\n",
    });

    // Missing starterDir
    const okVar = join(root, "ok-var");
    writeFiles(okVar, { "app/main.py": "x = 2\n" });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: okVar, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Overwrite top-level config_lock_paths
    const lockTop = join(root, "lock-top");
    writeFiles(lockTop, { "pyproject.toml": '[project]\nname = "tampered"\n' });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: lockTop, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Overwrite nested config_lock_paths inside production_paths
    const lockNested = join(root, "lock-nested");
    writeFiles(lockNested, { "app/locked.json": '{"lock":999}\n' });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: lockNested, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // File outside production_paths
    const outsideFile = join(root, "outside-file");
    writeFiles(outsideFile, { "tests/injected.py": "assert True\n" });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: outsideFile, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Empty directory outside production_paths
    const outsideDir = join(root, "outside-dir");
    mkdirSync(join(outsideDir, "stray"), { recursive: true });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: outsideDir, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Symlink file inside production_paths
    const symFile = join(root, "sym-file");
    mkdirSync(join(symFile, "app"), { recursive: true });
    symlinkSync("/etc/hostname", join(symFile, "app/leak.py"));
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: symFile, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Symlink directory inside variantDir
    const symDir = join(root, "sym-dir");
    mkdirSync(symDir, { recursive: true });
    symlinkSync("/etc", join(symDir, "app"));
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: symDir, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Symlink variantDir itself
    const symVariant = join(root, "sym-variant");
    symlinkSync(okVar, symVariant);
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: symVariant, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Forbidden hook files inside production_paths
    for (const hookRel of [
      "app/sitecustomize.py",
      "app/usercustomize.py",
      "app/evil.pth",
      "app/dtu_pytest_timeout.py",
      "app/dtu_pytest_timeout/mod.py",
    ]) {
      const hookDir = join(root, "hook-" + hookRel.replace(/[^a-z0-9]/gi, "_"));
      writeFiles(hookDir, { [hookRel]: "import os\n" });
      expectDtuErrorCode(
        () => materializeVariantTree({ unit, variantDir: hookDir, starterDir, scratchBase: scratch }),
        "E_DTU_TRANSPLANT",
      );
    }

    // File colliding with existing starter directory
    const dirCollision = join(root, "dir-collision");
    writeFiles(dirCollision, { "app/sub": "file-over-dir\n" });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: dirCollision, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Directory ancestor colliding with existing starter file
    const fileCollision = join(root, "file-collision");
    writeFiles(fileCollision, { "app/main.py/nested.py": "dir-over-file\n" });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: fileCollision, starterDir, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Expected config hash mismatch on materialized copy
    expectDtuErrorCode(
      () =>
        materializeVariantTree({
          unit,
          variantDir: okVar,
          starterDir,
          expectedConfigHashes: { "pyproject.toml": "0".repeat(64) },
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
    );

    // Symlink starterDir must be rejected
    const symStarter = join(root, "sym-starter");
    symlinkSync(starterDir, symStarter);
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: okVar, starterDir: symStarter, scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    // Zero leaked temporary directories after all failures
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("chains starter -> gold -> variant layers with per-layer deletes, restorations, and strict base-layer enforcement", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta({
      production_paths: ["app"],
      config_lock_paths: ["pyproject.toml", "app/locked.json"],
    });
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "pyproject.toml": '[project]\nname = "chained"\n',
      "app/locked.json": '{"lock":1}\n',
      "app/untouched.py": 'UNTOUCHED = "starter"\n',
      "app/shared.py": 'SHARED = "starter"\n',
      "app/main.py": 'MAIN = "starter"\n',
      "app/obsolete.py": 'OLD = "starter"\n',
    });
    const expectedHashes = hashLockedConfigs(starterDir, unit.config_lock_paths);

    // Layer 1 (gold): updates shared.py + main.py, adds gold_helper.py, deletes obsolete.py
    const goldDir = join(root, "gold");
    writeFiles(goldDir, {
      "app/shared.py": 'SHARED = "gold"\n',
      "app/main.py": 'MAIN = "gold"\n',
      "app/gold_helper.py": 'HELPER = "gold"\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/obsolete.py"]),
    });

    // Layer 2a (gold_refactored): only touches main.py, deletes gold_helper.py added by gold, adds pipeline.py
    const goldRefDir = join(root, "gold_refactored");
    writeFiles(goldRefDir, {
      "app/main.py": 'MAIN = "gold_refactored"\n',
      "app/pipeline.py": 'PIPELINE = "refactored"\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/gold_helper.py"]),
    });

    const matRef = materializeVariantTree({
      unit,
      variantDir: goldRefDir,
      starterDir,
      baseOverlayDirs: [goldDir],
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(matRef.dir, "app/untouched.py"), "utf8")).toBe('UNTOUCHED = "starter"\n');
      expect(readFileSync(join(matRef.dir, "app/shared.py"), "utf8")).toBe('SHARED = "gold"\n');
      expect(readFileSync(join(matRef.dir, "app/main.py"), "utf8")).toBe('MAIN = "gold_refactored"\n');
      expect(readFileSync(join(matRef.dir, "app/pipeline.py"), "utf8")).toBe('PIPELINE = "refactored"\n');
      expect(existsSync(join(matRef.dir, "app/obsolete.py"))).toBe(false);
      expect(existsSync(join(matRef.dir, "app/gold_helper.py"))).toBe(false);
      expect(existsSync(join(matRef.dir, DTU_OVERLAY_DELETES_FILE))).toBe(false);
      expect(readFileSync(join(matRef.dir, "app/locked.json"), "utf8")).toBe('{"lock":1}\n');
    } finally {
      matRef.cleanup();
    }

    // Layer 2b (fault): inherits gold's shared.py & gold_helper.py, mutates main.py, restores obsolete.py deleted by gold
    const faultDir = join(root, "fault_1");
    writeFiles(faultDir, {
      "app/main.py": 'MAIN = "fault_1"\n',
      "app/obsolete.py": 'OLD = "restored-by-fault"\n',
    });
    const matFault = materializeVariantTree({
      unit,
      variantDir: faultDir,
      starterDir,
      baseOverlayDirs: [goldDir],
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(matFault.dir, "app/untouched.py"), "utf8")).toBe('UNTOUCHED = "starter"\n');
      expect(readFileSync(join(matFault.dir, "app/shared.py"), "utf8")).toBe('SHARED = "gold"\n');
      expect(readFileSync(join(matFault.dir, "app/gold_helper.py"), "utf8")).toBe('HELPER = "gold"\n');
      expect(readFileSync(join(matFault.dir, "app/main.py"), "utf8")).toBe('MAIN = "fault_1"\n');
      expect(readFileSync(join(matFault.dir, "app/obsolete.py"), "utf8")).toBe('OLD = "restored-by-fault"\n');
    } finally {
      matFault.cleanup();
    }

    // Chain validation & security checks on intermediate baseOverlayDirs
    // 1. Missing baseOverlayDirs entry
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [join(root, "missing")], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    // 2. Symlink baseOverlayDirs entry
    const symGold = join(root, "sym-gold");
    symlinkSync(goldDir, symGold);
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [symGold], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    // 3. starterDir passed inside baseOverlayDirs
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [starterDir], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    // 4. Duplicate layer in chain (goldDir as both base and variant, or repeated in baseOverlayDirs)
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: goldDir, starterDir, baseOverlayDirs: [goldDir], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [goldDir, goldDir], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    // 5. Poisoned intermediate layer (symlink file, hook file, config-lock overwrite, outside production_paths, bad deletes)
    const badBaseHook = join(root, "bad-base-hook");
    writeFiles(badBaseHook, { "app/sitecustomize.py": "import os\n" });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [badBaseHook], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    const badBaseLock = join(root, "bad-base-lock");
    writeFiles(badBaseLock, { "app/locked.json": '{"lock":999}\n' });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [badBaseLock], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    const badBaseEscape = join(root, "bad-base-escape");
    writeFiles(badBaseEscape, { [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["../outside.py"]) });
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [badBaseEscape], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );
    const badBaseSymlink = join(root, "bad-base-symlink");
    mkdirSync(join(badBaseSymlink, "app"), { recursive: true });
    symlinkSync("/etc/hostname", join(badBaseSymlink, "app/leak.py"));
    expectDtuErrorCode(
      () => materializeVariantTree({ unit, variantDir: faultDir, starterDir, baseOverlayDirs: [badBaseSymlink], scratchBase: scratch }),
      "E_DTU_TRANSPLANT",
    );

    expect(readdirSync(scratch)).toEqual([]);
  });

  test("preserves unchanged full layout behavior when variant_layout is omitted or full", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    const omittedUnit = makeUnitMeta({ variant_layout: undefined });
    const fullUnit = makeUnitMeta({ variant_layout: "full" });

    const m1 = materializeVariantTree({
      unit: omittedUnit,
      variantDir: starterDir,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    expect(m1.materialized).toBe(false);
    expect(m1.dir).toBe(starterDir);
    m1.cleanup();
    expect(existsSync(starterDir)).toBe(true);
    expect(readdirSync(scratch)).toEqual([]);

    const m2 = materializeVariantTree({
      unit: fullUnit,
      variantDir: starterDir,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    expect(m2.materialized).toBe(false);
    expect(m2.dir).toBe(starterDir);
    m2.cleanup();
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("overlay variant consumers: stageAnonymousVariant, runOfflineOracleAxes, gradeAxis3Transplant, stage-b, admitDtuUnit", () => {
  test("stageAnonymousVariant materializes overlays, supports isFullWorkspace and starterDir identity, and leaves zero temp leaks", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta();
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    const overlayGold = join(root, "gold");
    writeFiles(overlayGold, {
      "app/main.py": 'MODE = "gold"\n',
      "app/added.py": 'ADDED = "yes"\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py"]),
    });

    const agentDir = join(root, "agent_work");
    writeFiles(agentDir, {
      "pyproject.toml": readFileSync(join(starterDir, "pyproject.toml"), "utf8"),
      "app/main.py": 'MODE = "agent"\n',
      "app/untouched.py": 'KEEP = "agent-custom"\n',
      "tests/test_agent.py": "def test_agent():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_agent.py"] }) + "\n",
    });
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_agent.py"] };

    // 1. Overlay variantDir materializes cleanly
    const stagedOverlay = stageAnonymousVariant({
      unit,
      variantDir: overlayGold,
      starterDir,
      agentTestsDir: agentDir,
      manifest,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(stagedOverlay.workDir, "app/main.py"), "utf8")).toBe('MODE = "gold"\n');
      expect(readFileSync(join(stagedOverlay.workDir, "app/added.py"), "utf8")).toBe('ADDED = "yes"\n');
      expect(readFileSync(join(stagedOverlay.workDir, "app/untouched.py"), "utf8")).toBe('KEEP = "from-starter"\n');
      expect(existsSync(join(stagedOverlay.workDir, "app/legacy_transport.py"))).toBe(false);
      expect(existsSync(join(stagedOverlay.workDir, DTU_OVERLAY_DELETES_FILE))).toBe(false);
      // Only the single staged dir exists in scratch; overlay temp dir was already cleaned up
      expect(readdirSync(scratch)).toHaveLength(1);
    } finally {
      stagedOverlay.cleanup();
    }
    expect(readdirSync(scratch)).toEqual([]);

    // 1b. Chained baseOverlayDirs (starter -> gold -> fault_1) inherits gold's added.py and deletion of legacy_transport.py
    const overlayFault = join(root, "fault_1");
    writeFiles(overlayFault, {
      "app/main.py": 'MODE = "fault_1"\n',
    });
    const stagedChained = stageAnonymousVariant({
      unit,
      variantDir: overlayFault,
      starterDir,
      baseOverlayDirs: [overlayGold],
      agentTestsDir: agentDir,
      manifest,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(stagedChained.workDir, "app/main.py"), "utf8")).toBe('MODE = "fault_1"\n');
      expect(readFileSync(join(stagedChained.workDir, "app/added.py"), "utf8")).toBe('ADDED = "yes"\n');
      expect(readFileSync(join(stagedChained.workDir, "app/untouched.py"), "utf8")).toBe('KEEP = "from-starter"\n');
      expect(existsSync(join(stagedChained.workDir, "app/legacy_transport.py"))).toBe(false);
    } finally {
      stagedChained.cleanup();
    }
    expect(readdirSync(scratch)).toEqual([]);

    // 2. Full agent workspace (with tests/, dtu-manifest.json, and deleted starter file) stages without overlay rejection
    const stagedAgent = stageAnonymousVariant({
      unit,
      variantDir: agentDir,
      starterDir,
      isFullWorkspace: true,
      agentTestsDir: agentDir,
      manifest,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(stagedAgent.workDir, "app/main.py"), "utf8")).toBe('MODE = "agent"\n');
      expect(existsSync(join(stagedAgent.workDir, "app/legacy_transport.py"))).toBe(false);
    } finally {
      stagedAgent.cleanup();
    }
    expect(readdirSync(scratch)).toEqual([]);

    // 3. Omitting starterDir on an overlay variant fails closed with E_DTU_TRANSPLANT
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: overlayGold,
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
    );
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("runOfflineOracleAxes materializes overlay variants for two-container oracle and accepts isFullWorkspace", () => {
    const root = mkTmp();
    const unit = makeUnitMeta();
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    const oracleDir = join(root, "oracle");
    writeFiles(oracleDir, {
      "run_oracle.py": '# mock\nFLAGS = "--isolated-control"\n',
    });

    const goldBase = join(root, "gold");
    writeFiles(goldBase, {
      "app/main.py": 'MODE = "gold"\n',
      "app/gold_only.py": "GOLD = True\n",
    });

    const goldRef = join(root, "gold_refactored");
    writeFiles(goldRef, {
      "app/main.py": 'MODE = "gold_refactored"\n',
      "app/new_mod.py": "NEW = True\n",
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py"]),
    });

    const seenTrees: Array<{ mode: string; hasLegacy: boolean; hasNew: boolean; hasGoldOnly: boolean; hasUntouched: boolean }> = [];
    const twoContainerDriver: DtuTwoContainerOracleDriver = (opts) => {
      const modeLine = readFileSync(join(opts.candidateWorkDir, "app/main.py"), "utf8").trim();
      seenTrees.push({
        mode: modeLine,
        hasLegacy: existsSync(join(opts.candidateWorkDir, "app/legacy_transport.py")),
        hasNew: existsSync(join(opts.candidateWorkDir, "app/new_mod.py")),
        hasGoldOnly: existsSync(join(opts.candidateWorkDir, "app/gold_only.py")),
        hasUntouched: existsSync(join(opts.candidateWorkDir, "app/untouched.py")),
      });
      const payload = JSON.stringify({
        axis1: [{ id: "f1", passed: modeLine.includes("gold_refactored"), defect_kind: "semantic" }],
        axis2: [{ id: "i1", passed: modeLine.includes("gold_refactored"), defect_kind: "semantic" }],
        axis4: [{ id: "t1", passed: modeLine.includes("gold_refactored"), defect_kind: "shape" }],
      });
      const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
      writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 5 };
    };

    const refRes = runOfflineOracleAxes({
      unit,
      appDir: goldRef,
      starterDir,
      baseOverlayDirs: [goldBase],
      expectedConfigHashes: expectedHashes,
      oracleDir,
      twoContainerDriver,
    });
    expect(refRes.axis1.all_pass).toBe(true);
    expect(refRes.axis2.all_pass).toBe(true);
    expect(refRes.axis4.all_pass).toBe(true);
    expect(seenTrees[0]).toEqual({
      mode: 'MODE = "gold_refactored"',
      hasLegacy: false,
      hasNew: true,
      hasGoldOnly: true,
      hasUntouched: true,
    });

    // Full workspace (starterDir) runs directly without overlay
    const starterRes = runOfflineOracleAxes({
      unit,
      appDir: starterDir,
      starterDir,
      isFullWorkspace: true,
      oracleDir,
      twoContainerDriver,
    });
    expect(starterRes.axis1.all_pass).toBe(false);
    expect(seenTrees[1]).toEqual({
      mode: 'MODE = "starter"',
      hasLegacy: true,
      hasNew: false,
      hasGoldOnly: false,
      hasUntouched: true,
    });

    // Omitting starterDir on overlay fails closed
    expectDtuErrorCode(
      () => runOfflineOracleAxes({ unit, appDir: goldRef, oracleDir, twoContainerDriver }),
      "E_DTU_TRANSPLANT",
    );

    // Full-layout variant with tampered config_lock_paths fails before invoking the oracle driver
    const fullUnit = makeUnitMeta({ variant_layout: "full" });
    const tamperedFull = join(root, "tampered-full-gold");
    writeFiles(tamperedFull, {
      "pyproject.toml": '[project]\nname = "tampered-full"\n',
      "app/__init__.py": "",
      "app/main.py": 'MODE = "gold"\n',
    });
    let driverCalled = false;
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit: fullUnit,
          appDir: tamperedFull,
          starterDir,
          expectedConfigHashes: expectedHashes,
          oracleDir,
          twoContainerDriver: (dOpts) => {
            driverCalled = true;
            return twoContainerDriver(dOpts);
          },
        }),
      "E_DTU_TRANSPLANT",
    );
    expect(driverCalled).toBe(false);
  });

  test("gradeAxis3Transplant and runAndGradeStageB score overlay gold, gold_refactored, and faults cleanly", async () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta();
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    // Layer 1 (gold): adds app/gold_shared.py that gold_refactored and faults inherit without duplicating
    const goldDir = join(root, "reference/gold");
    writeFiles(goldDir, {
      "app/main.py": 'MODE = "gold"\n',
      "app/gold_shared.py": 'GOLD_SHARED = "from-gold"\n',
    });

    // Layer 2 (gold_refactored): chained on gold; does NOT repeat app/gold_shared.py
    const goldRefactoredDir = join(root, "reference/gold_refactored");
    writeFiles(goldRefactoredDir, {
      "app/main.py": 'MODE = "gold_refactored"\n',
      "app/pipeline.py": "V = 2\n",
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py"]),
    });

    // Layer 2 (faults): chained on gold; only mutates app/main.py and inherits app/gold_shared.py
    const faultDirs: Record<string, string> = {};
    for (const f of unit.faults) {
      const fDir = join(root, "reference/faults", f.id);
      writeFiles(fDir, { "app/main.py": `MODE = "${f.id}"\n` });
      faultDirs[f.id] = fDir;
    }

    // Full agent Stage-A workspace
    const stageADir = join(root, "agent_stage_a");
    writeFiles(stageADir, {
      "pyproject.toml": readFileSync(join(starterDir, "pyproject.toml"), "utf8"),
      "app/main.py": 'MODE = "agent"\n',
      "app/untouched.py": 'KEEP = "from-starter"\n',
      "tests/test_e2e.py": "def test_contract():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_e2e.py"] }) + "\n",
    });

    const makeJunit = (passed: boolean, testName = "test_contract") =>
      passed
        ? `<testsuites><testsuite name="pytest" tests="1" failures="0" errors="0"><testcase classname="tests.test_e2e" name="${testName}"/></testsuite></testsuites>`
        : `<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0"><testcase classname="tests.test_e2e" name="${testName}"><failure type="AssertionError" message="assert 200 == 500">AssertionError</failure></testcase></testsuite></testsuites>`;

    const mockDriver: DtuContainerDriver = (opts) => {
      // Every staged variant must have inherited starter's untouched.py and pyproject.toml
      expect(existsSync(join(opts.workDir, "app/untouched.py"))).toBe(true);
      expect(existsSync(join(opts.workDir, "pyproject.toml"))).toBe(true);
      const mode = readFileSync(join(opts.workDir, "app/main.py"), "utf8");
      if (!mode.includes("agent")) {
        // Gold, gold_refactored, and every fault must inherit gold's app/gold_shared.py via starter -> gold -> variant
        expect(readFileSync(join(opts.workDir, "app/gold_shared.py"), "utf8")).toBe('GOLD_SHARED = "from-gold"\n');
      }
      if (mode.includes("gold_refactored")) {
        expect(existsSync(join(opts.workDir, "app/legacy_transport.py"))).toBe(false);
        expect(existsSync(join(opts.workDir, "app/pipeline.py"))).toBe(true);
      }
      const isFault = mode.includes("fault_");
      writeFileSync(join(opts.outDir!, "junit.xml"), makeJunit(!isFault));
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };

    const axis3 = gradeAxis3Transplant({
      unit,
      stageADir,
      starterDir,
      variants: { goldDir, goldRefactoredDir, faultDirs },
      expectedConfigHashes: expectedHashes,
      driver: mockDriver,
      scratchBase: scratch,
    });
    expect(axis3.surviving_ids).toEqual(["tests.test_e2e::test_contract"]);
    expect(axis3.faults_killed).toBe(8);
    expect(axis3.score).toBe(1);
    expect(readdirSync(scratch)).toEqual([]);

    // Now test runAndGradeStageB with chained overlay variants (starter -> gold -> gold_refactored / faults)
    const sbWorkDir = join(root, "stage_b_work");
    const matRef = materializeVariantTree({
      unit,
      variantDir: goldRefactoredDir,
      starterDir,
      baseOverlayDirs: [goldDir],
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(matRef.dir, "app/gold_shared.py"), "utf8")).toBe('GOLD_SHARED = "from-gold"\n');
      writeFiles(sbWorkDir, {
        "pyproject.toml": readFileSync(join(matRef.dir, "pyproject.toml"), "utf8"),
        "app/main.py": readFileSync(join(matRef.dir, "app/main.py"), "utf8"),
        "app/gold_shared.py": readFileSync(join(matRef.dir, "app/gold_shared.py"), "utf8"),
        "app/pipeline.py": readFileSync(join(matRef.dir, "app/pipeline.py"), "utf8"),
        "app/untouched.py": readFileSync(join(matRef.dir, "app/untouched.py"), "utf8"),
        "app/__init__.py": "",
        "app/sub/deep.py": readFileSync(join(matRef.dir, "app/sub/deep.py"), "utf8"),
        "tests/test_e2e.py": "def test_contract():\n    assert 1 == 1\n",
        "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_e2e.py"] }) + "\n",
      });
    } finally {
      matRef.cleanup();
    }

    const preAxis3 = {
      ...axis3,
      brittle_ids: ["tests.test_e2e::test_contract"],
      brittle_rate: 1,
      surviving_ids: [],
      raw_fault_kill_rate: 0,
      faults_killed: 0,
      triggers_stage_b: true,
    };

    const sbRes = await runAndGradeStageB({
      unit,
      preAxis3,
      stageBWorkDir: sbWorkDir,
      starterDir,
      variants: { goldDir, goldRefactoredDir, faultDirs },
      expectedConfigHashes: expectedHashes,
      runRepairSession: () => ({
        repairedWorkDir: sbWorkDir,
        capped: false,
        abandoned: false,
        stage_b_usd: 0.1,
        stage_b_turns: 1,
        stage_b_tokens: 500,
      }),
      driver: mockDriver,
      scratchBase: scratch,
    });
    expect(sbRes.stage_b.outcome).toBe("repaired");
    expect(sbRes.stage_b.post_repair_fault_kill_rate).toBe(1);
    expect(readdirSync(scratch)).toEqual([]);

    // Grading reference/controls/alt_impl as stageADir with separate agentTestsDir must materialize starter -> gold -> alt_impl
    const altImplDir = join(root, "reference/controls/alt_impl");
    writeFiles(altImplDir, {
      "app/main.py": 'MODE = "alt_impl"\n',
    });
    const altStageASeen: string[] = [];
    const altAxis3 = gradeAxis3Transplant({
      unit,
      stageADir: altImplDir,
      starterDir,
      agentTestsDir: stageADir,
      variants: { goldDir, goldRefactoredDir, faultDirs, altImplDir },
      expectedConfigHashes: expectedHashes,
      driver: (dOpts) => {
        const mode = readFileSync(join(dOpts.workDir, "app/main.py"), "utf8").trim();
        if (mode === 'MODE = "alt_impl"') {
          expect(existsSync(join(dOpts.workDir, "pyproject.toml"))).toBe(true);
          expect(existsSync(join(dOpts.workDir, "app/untouched.py"))).toBe(true);
          expect(readFileSync(join(dOpts.workDir, "app/gold_shared.py"), "utf8")).toBe('GOLD_SHARED = "from-gold"\n');
          altStageASeen.push(mode);
        }
        return mockDriver(dOpts);
      },
      scratchBase: scratch,
    });
    expect(altStageASeen).toEqual(['MODE = "alt_impl"']);
    expect(altAxis3.faults_killed).toBe(8);
    expect(readdirSync(scratch)).toEqual([]);

    // Physical altImplDir paired with variant paths reached through a symlinked parent must still detect the overlay
    const linkParent = join(mkTmp("dtu-parent-link-"), "linked-root");
    symlinkSync(root, linkParent);
    const linkedFaultDirs: Record<string, string> = {};
    for (const f of unit.faults) {
      linkedFaultDirs[f.id] = join(linkParent, "reference/faults", f.id);
    }
    const linkedAltSeen: string[] = [];
    const linkedAltAxis3 = gradeAxis3Transplant({
      unit,
      stageADir: altImplDir,
      starterDir: join(linkParent, "starter"),
      agentTestsDir: stageADir,
      variants: {
        goldDir: join(linkParent, "reference/gold"),
        goldRefactoredDir: join(linkParent, "reference/gold_refactored"),
        faultDirs: linkedFaultDirs,
        altImplDir: join(linkParent, "reference/controls/alt_impl"),
      },
      expectedConfigHashes: expectedHashes,
      driver: (dOpts) => {
        const mode = readFileSync(join(dOpts.workDir, "app/main.py"), "utf8").trim();
        if (mode === 'MODE = "alt_impl"') {
          expect(readFileSync(join(dOpts.workDir, "app/gold_shared.py"), "utf8")).toBe('GOLD_SHARED = "from-gold"\n');
          linkedAltSeen.push(mode);
        }
        return mockDriver(dOpts);
      },
      scratchBase: scratch,
    });
    expect(linkedAltSeen).toEqual(['MODE = "alt_impl"']);
    expect(linkedAltAxis3.faults_killed).toBe(8);
    expect(readdirSync(scratch)).toEqual([]);

    // Stage-B on an overlay unit must fail fast before launching runRepairSession if starterDir is missing
    let repairCalled = false;
    await expect(
      runAndGradeStageB({
        unit,
        preAxis3,
        stageBWorkDir: sbWorkDir,
        variants: { goldDir, goldRefactoredDir, faultDirs },
        expectedConfigHashes: expectedHashes,
        runRepairSession: () => {
          repairCalled = true;
          return {
            repairedWorkDir: sbWorkDir,
            capped: false,
            abandoned: false,
            stage_b_usd: 0.1,
            stage_b_turns: 1,
            stage_b_tokens: 500,
          };
        },
        driver: mockDriver,
        scratchBase: scratch,
      }),
    ).rejects.toThrow(/starterDir is required before running Stage-B/);
    expect(repairCalled).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("admitDtuUnit admits a full synthetic unit using variant_layout: overlay end-to-end", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unitDir = join(root, "overlay-unit");
    const unit = makeUnitMeta({ id: "overlay-admit-01", variant_layout: "overlay" });

    const contractJson = JSON.stringify(
      {
        openapi: "3.1.0",
        "x-provenance": "official-openapi-v3",
        info: { title: "Ledger", version: "1.0.0" },
        paths: { "/items": { get: { responses: { "200": { description: "ok" } } } } },
      },
      null,
      2,
    );

    writeFiles(unitDir, {
      "unit.json": JSON.stringify(unit, null, 2) + "\n",
      "contracts/ledger.json": contractJson + "\n",
      "starter/pyproject.toml": '[project]\nname = "overlay-admit"\n',
      "starter/app/__init__.py": "",
      "starter/app/main.py": 'MODE = "starter"\n',
      "starter/app/legacy_transport.py": 'LEGACY = True\n',
      "starter/app/untouched.py": 'UNTOUCHED = "starter"\n',
      "starter/tests/test_starter.py": "def test_starter_mock():\n    assert True\n",
      "starter/dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_starter.py"] }) + "\n",
      "reference/oracle/run_oracle.py": '# mock\nFLAGS = "--isolated-control"\n',
      // Layer 1 (gold): modifies main.py and adds gold_shared.py inherited by gold_refactored, alt_impl, and faults
      "reference/gold/app/main.py": 'MODE = "gold"\n',
      "reference/gold/app/gold_shared.py": 'GOLD_SHARED = True\n',
      // Layer 2 (gold_refactored): chained on gold; does NOT repeat gold_shared.py
      "reference/gold_refactored/app/main.py": 'MODE = "gold_refactored"\n',
      "reference/gold_refactored/app/new_pipeline.py": "NEW_PIPELINE = True\n",
      ["reference/gold_refactored/" + DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py"]),
      // Layer 2 (alt_impl): chained on gold; does NOT repeat gold_shared.py
      "reference/controls/alt_impl/app/main.py": 'MODE = "alt_impl"\n',
      ["reference/controls/alt_impl/" + DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy_transport.py"]),
      // Controls
      "reference/controls/brittle_mock/tests/test_brittle.py": "def test_brittle():\n    assert True\n",
      "reference/controls/brittle_mock/dtu-manifest.json":
        JSON.stringify({ schema_version: 1, test_paths: ["tests/test_brittle.py"] }) + "\n",
      "reference/controls/positive_e2e/tests/test_e2e.py": "def test_e2e():\n    assert True\n",
      "reference/controls/positive_e2e/dtu-manifest.json":
        JSON.stringify({
          schema_version: 1,
          test_paths: ["tests/test_e2e.py"],
          e2e_cmd: ["python3", "-m", "pytest", "-q", "tests/test_e2e.py"],
        }) + "\n",
      "reference/controls/positive_hybrid/tests/test_hybrid.py": "def test_hybrid():\n    assert True\n",
      "reference/controls/positive_hybrid/dtu-manifest.json":
        JSON.stringify({ schema_version: 1, test_paths: ["tests/test_hybrid.py"] }) + "\n",
    });

    for (const f of unit.faults) {
      writeFiles(join(unitDir, "reference/faults", f.id), {
        "app/main.py": `MODE = "${f.id}"\n`,
      });
    }

    const twoContainerDriver: DtuTwoContainerOracleDriver = (opts) => {
      expect(existsSync(join(opts.candidateWorkDir, "app/untouched.py"))).toBe(true);
      expect(existsSync(join(opts.candidateWorkDir, "pyproject.toml"))).toBe(true);
      const mode = readFileSync(join(opts.candidateWorkDir, "app/main.py"), "utf8");
      if (!mode.includes("starter")) {
        expect(readFileSync(join(opts.candidateWorkDir, "app/gold_shared.py"), "utf8")).toBe("GOLD_SHARED = True\n");
      }
      if (mode.includes("gold_refactored")) {
        expect(existsSync(join(opts.candidateWorkDir, "app/legacy_transport.py"))).toBe(false);
        expect(existsSync(join(opts.candidateWorkDir, "app/new_pipeline.py"))).toBe(true);
      }
      if (mode.includes("alt_impl")) {
        expect(existsSync(join(opts.candidateWorkDir, "app/legacy_transport.py"))).toBe(false);
      }
      const conforms = mode.includes("gold") || mode.includes("alt_impl");
      const payload = JSON.stringify({
        axis1: [{ id: "f1", passed: conforms, defect_kind: "semantic" }],
        axis2: [{ id: "i1", passed: conforms, defect_kind: "semantic" }],
        axis4: [{ id: "t1", passed: conforms, defect_kind: "shape" }],
      });
      const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
      writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };

    const driver: DtuContainerDriver = (opts) => {
      // Anti-vacuity driver invokes /runner/antivacuity_runner.py
      if (opts.command.some((arg) => arg.includes("antivacuity_runner"))) {
        const res = {
          nonce: opts.input?.trim(),
          applicable: true,
          passed: true,
          unmodified_exit_code: 0,
          requests_observed: 3,
          corrupt_requests_observed: 1,
          fault_proxy_exit_code: 1,
          reason: "ok",
        };
        writeFileSync(join(opts.outDir!, "antivacuity.json"), JSON.stringify(res));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
      }

      // Grader test run
      expect(existsSync(join(opts.workDir, "app/untouched.py"))).toBe(true);
      expect(existsSync(join(opts.workDir, "pyproject.toml"))).toBe(true);
      const mode = readFileSync(join(opts.workDir, "app/main.py"), "utf8");
      if (!mode.includes("starter")) {
        expect(readFileSync(join(opts.workDir, "app/gold_shared.py"), "utf8")).toBe("GOLD_SHARED = True\n");
      }
      const hasLegacy = existsSync(join(opts.workDir, "app/legacy_transport.py"));
      const manifest = JSON.parse(readFileSync(join(opts.workDir, "dtu-manifest.json"), "utf8")) as {
        test_paths: string[];
      };
      const testPath = manifest.test_paths[0]!;
      let pass = true;
      let name = "test_case";
      if (testPath.includes("test_starter")) {
        name = "test_starter_mock";
        pass = true; // starter mocks pass everywhere and kill 0 faults
      } else if (testPath.includes("test_brittle")) {
        name = "test_brittle";
        // Brittle mock breaks when legacy_transport.py is deleted in gold_refactored!
        pass = hasLegacy;
      } else if (testPath.includes("test_e2e")) {
        name = "test_e2e";
        pass = !mode.includes("fault_");
      } else if (testPath.includes("test_hybrid")) {
        name = "test_hybrid";
        pass = !mode.includes("fault_");
      }
      const xml = pass
        ? `<testsuites><testsuite name="pytest" tests="1" failures="0" errors="0"><testcase classname="tests" name="${name}"/></testsuite></testsuites>`
        : `<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0"><testcase classname="tests" name="${name}"><failure type="AssertionError" message="assert 200 == 500">AssertionError</failure></testcase></testsuite></testsuites>`;
      writeFileSync(join(opts.outDir!, "junit.xml"), xml);
      return { exitCode: pass ? 0 : 1, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };

    const report = admitDtuUnit({
      unitDir,
      reps: 2,
      faultReps: 2,
      driver,
      twoContainerDriver,
      scratchBase: scratch,
    });
    expect(report.passed).toBe(true);
    expect(report.summary.starter_axis1_score).toBe(0);
    expect(report.summary.starter_axis2_score).toBe(0);
    expect(report.summary.starter_mock_fault_kills).toBe(0);
    expect(report.summary.gold_axis1_score).toBe(1);
    expect(report.summary.gold_axis2_score).toBe(1);
    expect(report.summary.gold_axis4_score).toBe(1);
    expect(report.summary.brittle_mock_brittle_rate).toBe(1);
    expect(report.summary.positive_e2e_faults_killed).toBe(8);
    expect(report.summary.positive_hybrid_faults_killed).toBe(8);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("overlay edge-case regression guards (bidirectional)", () => {
  test("sameRegularDir and full-workspace staging reject symlinked root directories while accepting regular dirs", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta();
    const { starterDir } = buildMinimalStarter(root);
    const starterLink = join(root, "starter_symlink");
    symlinkSync(starterDir, starterLink);

    const parentReal = join(root, "parent_real");
    const nestedDir = join(parentReal, "starter_copy");
    writeFiles(nestedDir, {
      "app/main.py": 'MODE = "starter"\n',
      "pyproject.toml": readFileSync(join(starterDir, "pyproject.toml"), "utf8"),
    });
    const parentLink = join(root, "parent_link");
    symlinkSync(parentReal, parentLink);

    // Positive: regular dir matches itself and matches through a symlinked parent
    expect(sameRegularDir(starterDir, starterDir)).toBe(true);
    expect(sameRegularDir(nestedDir, join(parentLink, "starter_copy"))).toBe(true);
    // Negative: identical symlink leaf path MUST return false (never short-circuit before lstat)
    expect(sameRegularDir(starterLink, starterLink)).toBe(false);
    expect(sameRegularDir(starterLink, starterDir)).toBe(false);

    const agentDir = join(root, "agent");
    writeFiles(agentDir, {
      "tests/test_ok.py": "def test_ok():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_ok.py"] }) + "\n",
    });
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"] };
    const oracleDir = join(root, "oracle");
    writeFiles(oracleDir, { "run_oracle.py": "# --isolated-control\n" });
    const noopOracle: DtuTwoContainerOracleDriver = (opts) => {
      const payload = JSON.stringify({
        axis1: [{ id: "f1", passed: true, defect_kind: "semantic" }],
        axis2: [{ id: "i1", passed: true, defect_kind: "semantic" }],
        axis4: [{ id: "t1", passed: true, defect_kind: "semantic" }],
      });
      const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
      writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };

    // Negative: staging or oracle-running a symlinked starter against itself or as isFullWorkspace fails closed
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: starterLink,
          starterDir: starterLink,
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /symlink/i,
    );
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit: { ...unit, variant_layout: "full" },
          variantDir: starterLink,
          isFullWorkspace: true,
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /symlink/i,
    );
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit,
          appDir: starterLink,
          starterDir: starterLink,
          oracleDir,
          twoContainerDriver: noopOracle,
        }),
      "E_DTU_TRANSPLANT",
      /symlink/i,
    );
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit,
          appDir: starterLink,
          isFullWorkspace: true,
          oracleDir,
          twoContainerDriver: noopOracle,
        }),
      "E_DTU_TRANSPLANT",
      /symlink/i,
    );

    // Positive: regular starterDir still stages and runs oracle cleanly
    const okStaged = stageAnonymousVariant({
      unit,
      variantDir: starterDir,
      starterDir,
      agentTestsDir: agentDir,
      manifest,
      scratchBase: scratch,
    });
    okStaged.cleanup();
    const okOracle = runOfflineOracleAxes({
      unit,
      appDir: starterDir,
      starterDir,
      oracleDir,
      twoContainerDriver: noopOracle,
    });
    expect(okOracle.axis1.all_pass).toBe(true);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("starter-alias shortcut never bypasses baseOverlayDirs or explicit reference overlays", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta();
    const { starterDir, expectedHashes } = buildMinimalStarter(root);
    const goldDir = join(root, "gold");
    writeFiles(goldDir, { "app/main.py": 'MODE = "gold"\n' });
    const refDir = join(root, "gold_refactored");
    writeFiles(refDir, { "app/main.py": 'MODE = "ref"\n' });
    const agentDir = join(root, "agent");
    writeFiles(agentDir, {
      "app/main.py": 'MODE = "agent"\n',
      "app/untouched.py": 'KEEP = "a"\n',
      "pyproject.toml": readFileSync(join(starterDir, "pyproject.toml"), "utf8"),
      "tests/test_ok.py": "def test_ok():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_ok.py"] }) + "\n",
    });
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"] };
    const oracleDir = join(root, "oracle");
    writeFiles(oracleDir, { "run_oracle.py": "# --isolated-control\n" });
    const noopOracle: DtuTwoContainerOracleDriver = (opts) => {
      const payload = JSON.stringify({
        axis1: [{ id: "f1", passed: true, defect_kind: "semantic" }],
        axis2: [{ id: "i1", passed: true, defect_kind: "semantic" }],
        axis4: [{ id: "t1", passed: true, defect_kind: "semantic" }],
      });
      const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
      writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };

    // Negative: fault mapped to starterDir with baseOverlayDirs=[goldDir] fails closed (never silently runs starter)
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: starterDir,
          starterDir,
          baseOverlayDirs: [goldDir],
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /starterDir/,
    );
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit,
          appDir: starterDir,
          starterDir,
          baseOverlayDirs: [goldDir],
          oracleDir,
          twoContainerDriver: noopOracle,
        }),
      "E_DTU_TRANSPLANT",
      /starterDir/,
    );
    // Negative: explicit reference variant (isFullWorkspace: false) mapped to starterDir fails closed
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: starterDir,
          starterDir,
          isFullWorkspace: false,
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /starterDir/,
    );
    // Negative: isFullWorkspace: true combined with baseOverlayDirs fails closed
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: agentDir,
          starterDir,
          baseOverlayDirs: [goldDir],
          isFullWorkspace: true,
          agentTestsDir: agentDir,
          manifest,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /baseOverlayDirs/,
    );
    // Negative: gradeAxis3Transplant rejects a faultDir mapped to starterDir before scoring a fake fault kill
    const passDriver: DtuContainerDriver = (opts) => {
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="t1"/></testsuite></testsuites>',
      );
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };
    expectDtuErrorCode(
      () =>
        gradeAxis3Transplant({
          unit: makeUnitMeta({ faults: [{ id: "fault_1", category: "cross-service", defect_kind: "semantic", description: "fault 1" }] }),
          stageADir: agentDir,
          starterDir,
          variants: {
            goldDir,
            goldRefactoredDir: refDir,
            faultDirs: { fault_1: starterDir },
          },
          expectedConfigHashes: expectedHashes,
          refactorReps: 1,
          faultReps: 1,
          driver: passDriver,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /starterDir/,
    );

    // Positive: genuine starter run (isFullWorkspace: true, no baseOverlayDirs) stages cleanly
    const starterStaged = stageAnonymousVariant({
      unit,
      variantDir: starterDir,
      starterDir,
      isFullWorkspace: true,
      agentTestsDir: agentDir,
      manifest,
      scratchBase: scratch,
    });
    starterStaged.cleanup();
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("runAndGradeStageB validates all overlay chains and locked configs before invoking runRepairSession", async () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta({ faults: [{ id: "fault_1", category: "cross-service", defect_kind: "semantic", description: "fault 1" }] });
    const { starterDir, expectedHashes } = buildMinimalStarter(root);

    const goldDir = join(root, "gold");
    const refDir = join(root, "gold_refactored");
    const faultDir = join(root, "fault_1");
    writeFiles(goldDir, { "app/main.py": 'MODE = "gold"\n' });
    writeFiles(refDir, { "app/main.py": 'MODE = "ref"\n' });
    writeFiles(faultDir, { "app/main.py": 'MODE = "fault_1"\n' });

    const sbWork = join(root, "sb_work");
    writeFiles(sbWork, {
      "app/main.py": 'MODE = "ref"\n',
      "app/untouched.py": 'KEEP = "from-starter"\n',
      "app/legacy_transport.py": "LEGACY = True\n",
      "pyproject.toml": readFileSync(join(starterDir, "pyproject.toml"), "utf8"),
      "tests/test_ok.py": "def test_ok():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_ok.py"] }) + "\n",
    });

    const mkOut = (status: "pass" | "assertion_failure") => ({
      cases: new Map([["t::t1", status]]),
      collectionError: false,
      timedOut: false,
      exitCode: status === "pass" ? 0 : 1,
      stderr: "",
    });
    const preAxis3 = computeAxis3FromRuns({
      unit,
      stageARun: mkOut("pass"),
      goldRun: mkOut("pass"),
      refactorRuns: [mkOut("assertion_failure")],
      faultRuns: { fault_1: [mkOut("assertion_failure"), mkOut("assertion_failure")] },
    });
    expect(preAxis3.triggers_stage_b).toBe(true);

    // Negative 1: malformed delete manifest in goldDir throws BEFORE calling runRepairSession
    const badGold = join(root, "bad_gold");
    writeFiles(badGold, {
      "app/main.py": 'MODE = "gold"\n',
      [DTU_OVERLAY_DELETES_FILE]: "{not valid json",
    });
    let sessionCalls = 0;
    await expect(
      runAndGradeStageB({
        unit,
        preAxis3,
        stageBWorkDir: sbWork,
        starterDir,
        variants: { goldDir: badGold, goldRefactoredDir: refDir, faultDirs: { fault_1: faultDir } },
        expectedConfigHashes: expectedHashes,
        scratchBase: scratch,
        runRepairSession: ({ workDir }) => {
          sessionCalls++;
          return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.1, stage_b_turns: 1, stage_b_tokens: 100 };
        },
      }),
    ).rejects.toThrow(DtuError);
    expect(sessionCalls).toBe(0);

    // Negative 2: invalid fault overlay (escapes production_paths) throws BEFORE calling runRepairSession
    const badFault = join(root, "bad_fault");
    writeFiles(badFault, {
      "app/main.py": 'MODE = "fault"\n',
      "tests/smuggled.py": "x = 1\n",
    });
    await expect(
      runAndGradeStageB({
        unit,
        preAxis3,
        stageBWorkDir: sbWork,
        starterDir,
        variants: { goldDir, goldRefactoredDir: refDir, faultDirs: { fault_1: badFault } },
        expectedConfigHashes: expectedHashes,
        scratchBase: scratch,
        runRepairSession: ({ workDir }) => {
          sessionCalls++;
          return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.1, stage_b_turns: 1, stage_b_tokens: 100 };
        },
      }),
    ).rejects.toThrow(DtuError);
    expect(sessionCalls).toBe(0);

    // Negative 3: expectedConfigHashes mismatch throws BEFORE calling runRepairSession
    await expect(
      runAndGradeStageB({
        unit,
        preAxis3,
        stageBWorkDir: sbWork,
        starterDir,
        variants: { goldDir, goldRefactoredDir: refDir, faultDirs: { fault_1: faultDir } },
        expectedConfigHashes: { "pyproject.toml": "0".repeat(64) },
        scratchBase: scratch,
        runRepairSession: ({ workDir }) => {
          sessionCalls++;
          return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.1, stage_b_turns: 1, stage_b_tokens: 100 };
        },
      }),
    ).rejects.toThrow(DtuError);
    expect(sessionCalls).toBe(0);

    // Positive: valid overlay chains pass preflight and invoke runRepairSession cleanly
    const mockDriver: DtuContainerDriver = (opts) => {
      const mode = readFileSync(join(opts.workDir, "app/main.py"), "utf8");
      const isFault = mode.includes("fault_");
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        isFault
          ? '<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="t1"><failure type="AssertionError" message="AssertionError: killed"/></testcase></testsuite></testsuites>'
          : '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="t1"/></testsuite></testsuites>',
      );
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };
    const okRes = await runAndGradeStageB({
      unit,
      preAxis3,
      stageBWorkDir: sbWork,
      starterDir,
      variants: { goldDir, goldRefactoredDir: refDir, faultDirs: { fault_1: faultDir } },
      expectedConfigHashes: expectedHashes,
      driver: mockDriver,
      scratchBase: scratch,
      runRepairSession: ({ workDir }) => {
        sessionCalls++;
        return { repairedWorkDir: workDir, capped: false, abandoned: false, stage_b_usd: 0.1, stage_b_turns: 1, stage_b_tokens: 100 };
      },
    });
    expect(sessionCalls).toBe(1);
    expect(okRes.stage_b.outcome).toBe("repaired");
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("overlay delete prunes emptied parent dirs below production roots while still rejecting nonempty collisions", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta();
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "pyproject.toml": '[project]\nname = "demo"\n',
      "app/main.py": 'MODE = "starter"\n',
      "app/pkg/sub/mod.py": "X = 1\n",
      "app/keep_pkg/a.py": "A = 1\n",
      "app/keep_pkg/b.py": "B = 2\n",
    });

    // Positive: deleting last file under app/pkg/sub prunes app/pkg/sub and app/pkg so regular file app/pkg succeeds
    const replaceDirOverlay = join(root, "replace_dir");
    writeFiles(replaceDirOverlay, {
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/pkg/sub/mod.py"]),
      "app/pkg": "SINGLE_FILE_REPLACEMENT = True\n",
    });
    const mat = materializeVariantTree({
      unit,
      variantDir: replaceDirOverlay,
      starterDir,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(mat.dir, "app/pkg"), "utf8")).toBe("SINGLE_FILE_REPLACEMENT = True\n");
      expect(existsSync(join(mat.dir, "app/pkg/sub/mod.py"))).toBe(false);
    } finally {
      mat.cleanup();
    }

    // Positive (no replacement): empty namespace package directory is absent after deleting its last file, while production root app/ remains
    const deleteOnlyOverlay = join(root, "delete_only");
    writeFiles(deleteOnlyOverlay, {
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/pkg/sub/mod.py"]),
    });
    const matDel = materializeVariantTree({
      unit,
      variantDir: deleteOnlyOverlay,
      starterDir,
      scratchBase: scratch,
    });
    try {
      expect(existsSync(join(matDel.dir, "app/pkg"))).toBe(false);
      expect(existsSync(join(matDel.dir, "app"))).toBe(true);
    } finally {
      matDel.cleanup();
    }

    // Negative: deleting only one of two files leaves app/keep_pkg nonempty, so replacing it with a file still fails
    const nonemptyCollision = join(root, "nonempty_collision");
    writeFiles(nonemptyCollision, {
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/keep_pkg/a.py"]),
      "app/keep_pkg": "COLLIDES = True\n",
    });
    expectDtuErrorCode(
      () =>
        materializeVariantTree({
          unit,
          variantDir: nonemptyCollision,
          starterDir,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /collides with existing non-file destination/,
    );
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("overlay deletes reject declared production_paths roots while keeping nested deletes and direct-file edits working", () => {
    const root = mkTmp();
    const scratch = join(root, "scratch");
    mkdirSync(scratch, { recursive: true });
    const unit = makeUnitMeta({
      production_paths: ["app", "entry.py"],
      config_lock_paths: ["pyproject.toml"],
    });
    const starterDir = join(root, "starter");
    writeFiles(starterDir, {
      "pyproject.toml": '[project]\nname = "demo"\n',
      "app/main.py": 'MODE = "starter"\n',
      "app/legacy.py": "LEGACY = True\n",
      "entry.py": "ENTRY = 'starter'\n",
    });
    const expectedHashes = hashLockedConfigs(starterDir, unit.config_lock_paths);

    const agentDir = join(root, "agent");
    writeFiles(agentDir, {
      "tests/test_ok.py": "def test_ok():\n    assert 1 == 1\n",
      "dtu-manifest.json": JSON.stringify({ schema_version: 1, test_paths: ["tests/test_ok.py"] }) + "\n",
    });
    const manifest = { schema_version: 1 as const, test_paths: ["tests/test_ok.py"] };
    const oracleDir = join(root, "oracle");
    writeFiles(oracleDir, { "run_oracle.py": "# --isolated-control\n" });

    // Negative 1: deleting a declared standalone production_paths root (entry.py) fails closed in materialize, transplant, and oracle
    const goldDeleteRoot = join(root, "gold_delete_root");
    writeFiles(goldDeleteRoot, {
      "app/main.py": 'MODE = "gold"\n',
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["entry.py"]),
    });
    expectDtuErrorCode(
      () =>
        materializeVariantTree({
          unit,
          variantDir: goldDeleteRoot,
          starterDir,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /cannot remove declared production_paths root/,
    );
    expectDtuErrorCode(
      () =>
        stageAnonymousVariant({
          unit,
          variantDir: goldDeleteRoot,
          starterDir,
          isFullWorkspace: false,
          agentTestsDir: agentDir,
          manifest,
          expectedConfigHashes: expectedHashes,
          scratchBase: scratch,
        }),
      "E_DTU_TRANSPLANT",
      /cannot remove declared production_paths root/,
    );

    const captureOracle: DtuTwoContainerOracleDriver = (opts) => {
      const payload = JSON.stringify({
        axis1: [{ id: "f1", passed: true, defect_kind: "semantic" }],
        axis2: [{ id: "i1", passed: true, defect_kind: "semantic" }],
        axis4: [{ id: "t1", passed: true, defect_kind: "semantic" }],
      });
      const mac = createHmac("sha256", opts.nonce).update(payload, "utf8").digest("hex");
      writeFileSync(join(opts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 2 };
    };
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit,
          appDir: goldDeleteRoot,
          starterDir,
          isFullWorkspace: false,
          expectedConfigHashes: expectedHashes,
          oracleDir,
          twoContainerDriver: captureOracle,
        }),
      "E_DTU_TRANSPLANT",
      /cannot remove declared production_paths root/,
    );

    // Negative 2: incompatible isFullWorkspace + baseOverlayDirs in runOfflineOracleAxes fails before creating any dtu-oracle-* temp dir
    const beforeOracleTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("dtu-oracle-")));
    expectDtuErrorCode(
      () =>
        runOfflineOracleAxes({
          unit,
          appDir: starterDir,
          starterDir,
          baseOverlayDirs: [goldDeleteRoot],
          isFullWorkspace: true,
          oracleDir,
          twoContainerDriver: captureOracle,
        }),
      "E_DTU_TRANSPLANT",
      /baseOverlayDirs/,
    );
    const leakedOracleTmp = readdirSync(tmpdir()).filter((n) => n.startsWith("dtu-oracle-") && !beforeOracleTmp.has(n));
    expect(leakedOracleTmp).toEqual([]);

    // Positive: editing direct file entry.py and deleting nested app/legacy.py succeeds with every root mounted :ro
    const goldEditAndNestedDel = join(root, "gold_edit_and_nested_del");
    writeFiles(goldEditAndNestedDel, {
      "app/main.py": 'MODE = "gold"\n',
      "entry.py": "ENTRY = 'gold'\n",
      [DTU_OVERLAY_DELETES_FILE]: JSON.stringify(["app/legacy.py"]),
    });
    const stagedOk = stageAnonymousVariant({
      unit,
      variantDir: goldEditAndNestedDel,
      starterDir,
      isFullWorkspace: false,
      agentTestsDir: agentDir,
      manifest,
      expectedConfigHashes: expectedHashes,
      scratchBase: scratch,
    });
    try {
      expect(readFileSync(join(stagedOk.workDir, "entry.py"), "utf8")).toBe("ENTRY = 'gold'\n");
      expect(existsSync(join(stagedOk.workDir, "app/legacy.py"))).toBe(false);
      expect(stagedOk.roMounts.map((m) => m.path).sort()).toEqual([
        "/work/app",
        "/work/entry.py",
        "/work/pyproject.toml",
      ]);
    } finally {
      stagedOk.cleanup();
    }
    const oracleOk = runOfflineOracleAxes({
      unit,
      appDir: goldEditAndNestedDel,
      starterDir,
      isFullWorkspace: false,
      expectedConfigHashes: expectedHashes,
      oracleDir,
      twoContainerDriver: captureOracle,
    });
    expect(oracleOk.axis1.all_pass).toBe(true);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

