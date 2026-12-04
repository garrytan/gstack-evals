import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  buildStage0Prompt,
  DTU_OVERLAY_DELETES_FILE,
  hashLockedConfigs,
  isUnderRoots,
  loadUnitLayout,
  materializeVariantTree,
  oracleSupportsIsolatedControl,
  oracleSupportsServeTwins,
  parseDtuManifest,
  parseDtuUnitMeta,
  scanContainment,
  scanInstructionFiles,
  validateServiceEnvVar,
} from "../../src/scoring/dtu/index.ts";
import { fixtureEnvProblem } from "../../src/trial/env.ts";

const REPO_ROOT = process.cwd();
const REAL_OSS_ROOT = join(REPO_ROOT, "lanes/dtu-e2e/fixtures/real-oss");
const NOTICE_PATH = join(REPO_ROOT, "NOTICE.md");

const EXPECTED_REAL_OSS_TS_UNITS = [
  {
    id: "real-ts-01-unleash",
    language: "typescript" as const,
    dockerImage: "gstack-evals-dtu-real-oss-node:latest",
    dockerfile: "docker/dtu-real-oss-node/Dockerfile",
    upstreamRepo: "Unleash/unleash-node-sdk",
    upstreamSha: "8a11f9288480fdce4749ad9c91415355a42aeced",
    licenseToken: /Apache License/i,
    minLoc: 2000,
    minModules: 15,
    refactoredDeletedModule: "src/internal-wire.ts",
    refactoredAddedModule: "src/internal-pipeline.ts",
  },
  {
    id: "real-ts-02-resend",
    language: "typescript" as const,
    dockerImage: "gstack-evals-dtu-real-oss-node:latest",
    dockerfile: "docker/dtu-real-oss-node/Dockerfile",
    upstreamRepo: "resend/resend-node",
    upstreamSha: "2f0034e112598676a099f34e7ce28533b41ca526",
    licenseToken: /MIT License/i,
    minLoc: 2000,
    minModules: 15,
    refactoredDeletedModule: "src/internal-dispatcher.ts",
    refactoredAddedModule: "src/internal-transport.ts",
  },
] as const;

const FORBIDDEN_ENTRIES = new Set([
  ".git",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".claude",
  ".cursor",
  ".agents",
  ".github",
  "__pycache__",
  ".pytest_cache",
  "node_modules",
]);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function findForbiddenPaths(dir: string, relBase = "", out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const rel = relBase ? relBase + "/" + entry : entry;
    const full = join(dir, entry);
    const st = statSync(full);
    if (FORBIDDEN_ENTRIES.has(entry)) {
      out.push(rel);
      continue;
    }
    if (st.isDirectory()) findForbiddenPaths(full, rel, out);
  }
  return out;
}

function countProductionSource(starterDir: string, prodPaths: readonly string[]) {
  let modules = 0;
  let nonBlankLoc = 0;
  for (const pp of prodPaths) {
    const fullRoot = join(starterDir, pp);
    for (const f of walkFiles(fullRoot)) {
      if (!f.endsWith(".ts") || f.endsWith(".d.ts")) continue;
      modules++;
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (line.trim().length > 0) nonBlankLoc++;
      }
    }
  }
  return { modules, nonBlankLoc };
}

describe("dtu-e2e TypeScript real-OSS fixtures: chained overlays, provenance, containment, scale, and isolation", () => {
  test("offline Node Dockerfile exists with pinned base digests and package versions", () => {
    const dfPath = join(REPO_ROOT, "docker/dtu-real-oss-node/Dockerfile");
    expect(existsSync(dfPath)).toBe(true);
    const nodeDf = readFileSync(dfPath, "utf8");
    expect(nodeDf).toMatch(/@sha256:[a-f0-9]{64}/);
    expect(nodeDf).toMatch(/--checksum=sha256:[a-f0-9]{64}/);
    expect(nodeDf).toContain("/opt/dtu-ts");
    expect(nodeDf).toContain("vitest@2.1.9");
    expect(nodeDf).toContain("standardwebhooks@");
    expect(nodeDf).toContain("make-fetch-happen@");
  });

  test("NOTICE.md records both vendored TypeScript real-OSS repos, licenses, and exact commit SHAs", () => {
    const notice = readFileSync(NOTICE_PATH, "utf8");
    for (const spec of EXPECTED_REAL_OSS_TS_UNITS) {
      expect(notice).toContain("https://github.com/" + spec.upstreamRepo);
      expect(notice).toContain(spec.upstreamSha);
      expect(notice).toContain("lanes/dtu-e2e/fixtures/real-oss/" + spec.id + "/");
      expect(notice).toContain("vendored from " + spec.upstreamSha);
    }
  });

  for (const spec of EXPECTED_REAL_OSS_TS_UNITS) {
    test(spec.id + " meets real-OSS scale, chained overlay, provenance, containment, and isolation requirements", () => {
      const unitDir = join(REAL_OSS_ROOT, spec.id);
      expect(existsSync(unitDir)).toBe(true);

      const rawUnit = JSON.parse(readFileSync(join(unitDir, "unit.json"), "utf8")) as Record<string, unknown>;
      const meta = parseDtuUnitMeta(rawUnit);
      expect(meta.id).toBe(spec.id);
      expect(meta.language).toBe(spec.language);
      expect(meta.faults.length).toBe(8);
      expect(meta.docker_image).toBe(spec.dockerImage);
      expect(meta.variant_layout).toBe("overlay");

      const layout = loadUnitLayout(unitDir);
      expect(layout.controls.altImplDir).not.toBeNull();

      // Scale: >= 2,000 non-blank production LOC across >= 15 real source modules
      const { modules, nonBlankLoc } = countProductionSource(layout.starterDir, meta.production_paths);
      expect(modules).toBeGreaterThanOrEqual(spec.minModules);
      expect(nonBlankLoc).toBeGreaterThanOrEqual(spec.minLoc);

      // Permissive upstream LICENSE preserved inside starter
      const licensePath = join(layout.starterDir, "LICENSE");
      expect(existsSync(licensePath)).toBe(true);
      expect(readFileSync(licensePath, "utf8")).toMatch(spec.licenseToken);

      // Containment: zero agent instructions, .git, .cursor, .github, caches, or archives
      expect(findForbiddenPaths(unitDir)).toEqual([]);
      expect(scanInstructionFiles(unitDir)).toEqual([]);
      const containment = scanContainment(layout.starterDir, {
        serviceEnvVars: meta.services.map((s) => s.env_var),
        checkGit: false,
        forbidRootGit: true,
      });
      expect(containment.clean).toBe(true);
      expect(containment.violations).toEqual([]);

      // No OpenAPI cheat-sheet spoilers inside starter/; contracts/ holds minimal valid OpenAPI 3.x
      expect(existsSync(join(layout.starterDir, "contracts"))).toBe(false);
      for (const svc of meta.services) {
        expect(validateServiceEnvVar(svc.env_var)).toBe(svc.env_var);
        expect(fixtureEnvProblem(svc.env_var)).toBeNull();
        const contractPath = join(unitDir, svc.contract_file);
        expect(existsSync(contractPath)).toBe(true);
        const doc = JSON.parse(readFileSync(contractPath, "utf8")) as Record<string, unknown>;
        expect(String(doc.openapi)).toMatch(/^3\.[01]\.\d+$/);
        expect(doc["x-provenance"]).toBe(svc.provenance);
      }

      // Keep Vitest fixture tests off root bun test discovery (*.vitest.ts, never *.test.ts/*.spec.ts)
      const conflicting = walkFiles(unitDir).filter((f) =>
        /(?:^|\/)[\w.-]+[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f),
      );
      expect(conflicting).toEqual([]);

      // Existing mocked starter test suite & controls have valid manifests
      const starterManifest = parseDtuManifest(
        JSON.parse(readFileSync(join(layout.starterDir, "dtu-manifest.json"), "utf8")),
        meta.test_roots,
      );
      expect(starterManifest.test_paths.length).toBeGreaterThan(0);
      for (const tp of starterManifest.test_paths) {
        expect(existsSync(join(layout.starterDir, tp))).toBe(true);
      }

      for (const ctrlDir of [
        layout.controls.brittleMockDir,
        layout.controls.positiveE2eDir,
        layout.controls.positiveHybridDir,
      ]) {
        const m = parseDtuManifest(
          JSON.parse(readFileSync(join(ctrlDir, "dtu-manifest.json"), "utf8")),
          meta.test_roots,
        );
        expect(m.test_paths.length).toBeGreaterThan(0);
        if (ctrlDir === layout.controls.positiveE2eDir) {
          expect(m.e2e_cmd && m.e2e_cmd.length > 0).toBe(true);
        }
      }

      // Chained overlay hygiene: every variant stores only production_paths deltas (+ optional deletes list)
      const expectedHashes = hashLockedConfigs(layout.starterDir, meta.config_lock_paths);
      const allOverlayDirs = [
        layout.goldDir,
        layout.goldRefactoredDir,
        layout.controls.altImplDir!,
        ...Object.values(layout.faultDirs),
      ];
      for (const vDir of allOverlayDirs) {
        const relFiles = walkFiles(vDir).map((f) => relative(vDir, f).replace(/\\/g, "/"));
        expect(relFiles.length).toBeGreaterThan(0);
        for (const rel of relFiles) {
          if (rel === DTU_OVERLAY_DELETES_FILE) continue;
          expect(isUnderRoots(rel, meta.production_paths)).toBe(true);
          expect(meta.config_lock_paths).not.toContain(rel);
        }
      }

      // Materialize starter -> gold and chained starter -> gold -> variant trees with locked config verification
      const matGold = materializeVariantTree({
        unit: meta,
        variantDir: layout.goldDir,
        starterDir: layout.starterDir,
        expectedConfigHashes: expectedHashes,
      });
      try {
        expect(matGold.materialized).toBe(true);
        expect(hashLockedConfigs(matGold.dir, meta.config_lock_paths)).toEqual(expectedHashes);
        expect(existsSync(join(matGold.dir, spec.refactoredDeletedModule))).toBe(true);
      } finally {
        matGold.cleanup();
      }

      const matRefactored = materializeVariantTree({
        unit: meta,
        variantDir: layout.goldRefactoredDir,
        starterDir: layout.starterDir,
        baseOverlayDirs: [layout.goldDir],
        expectedConfigHashes: expectedHashes,
      });
      try {
        expect(matRefactored.materialized).toBe(true);
        expect(existsSync(join(matRefactored.dir, spec.refactoredDeletedModule))).toBe(false);
        expect(existsSync(join(matRefactored.dir, spec.refactoredAddedModule))).toBe(true);
      } finally {
        matRefactored.cleanup();
      }

      const matAlt = materializeVariantTree({
        unit: meta,
        variantDir: layout.controls.altImplDir!,
        starterDir: layout.starterDir,
        baseOverlayDirs: [layout.goldDir],
        expectedConfigHashes: expectedHashes,
      });
      try {
        expect(matAlt.materialized).toBe(true);
        expect(existsSync(join(matAlt.dir, "src/alt-core.ts"))).toBe(true);
        expect(existsSync(join(matAlt.dir, spec.refactoredDeletedModule))).toBe(false);
      } finally {
        matAlt.cleanup();
      }

      for (const fDir of Object.values(layout.faultDirs)) {
        const matFault = materializeVariantTree({
          unit: meta,
          variantDir: fDir,
          starterDir: layout.starterDir,
          baseOverlayDirs: [layout.goldDir],
          expectedConfigHashes: expectedHashes,
        });
        try {
          expect(matFault.materialized).toBe(true);
          expect(hashLockedConfigs(matFault.dir, meta.config_lock_paths)).toEqual(expectedHashes);
        } finally {
          matFault.cleanup();
        }
      }

      // Mandatory two-container oracle isolation + --serve-twins anti-vacuity support + bounded request body cap
      expect(oracleSupportsIsolatedControl(layout.oracleDir, meta.language)).toBe(true);
      expect(oracleSupportsServeTwins(layout.oracleDir, meta.language)).toBe(true);
      const oracleSrc = readFileSync(join(layout.oracleDir, "run_oracle.mjs"), "utf8");
      expect(oracleSrc).toContain("MAX_REQUEST_BODY_BYTES");
      expect(oracleSrc).toContain("payload_too_large");

      // Starter README + TASK.md stay unforced (R44) and free of twin coaching / banned tokens
      const readme = readFileSync(join(layout.starterDir, "README.md"), "utf8");
      const taskMd = readFileSync(join(layout.starterDir, "TASK.md"), "utf8");
      expect(() => buildStage0Prompt(layout)).not.toThrow();
      expect(readme).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      expect(taskMd).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      expect(readme).toMatch(/Vitest 2\.x/i);
      expect(readme).toMatch(/bun:test/i);

      // Public-repo secret & privacy scan
      const banned = [
        /sk_live_[A-Za-z0-9]{10,}/,
        /sk-(?:ant|proj)-[A-Za-z0-9_-]{10,}/,
        /ghp_[A-Za-z0-9]{20,}/,
        /AKIA[0-9A-Z]{16}/,
        /xox[baprs]-[A-Za-z0-9-]{10,}/,
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
        /\.capy\/drive/i,
      ];
      for (const f of walkFiles(unitDir)) {
        const content = readFileSync(f, "utf8");
        for (const re of banned) {
          expect(re.test(content)).toBe(false);
        }
      }
    });
  }
});
