import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  buildStage0Prompt,
  DTU_OVERLAY_DELETES_FILE,
  hashLockedConfigs,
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

const EXPECTED_REAL_OSS_PY_UNITS = [
  {
    id: "real-py-01-pagerduty",
    dockerImage: "gstack-evals-dtu-real-oss-py:latest",
    upstreamRepo: "PagerDuty/python-pagerduty",
    upstreamSha: "2791763da87327e2b5c5d00bca3229ad153ec4c1",
    licenseToken: /MIT|Permission is hereby granted/i,
    minLoc: 2000,
    minModules: 15,
  },
  {
    id: "real-py-02-replicate",
    dockerImage: "gstack-evals-dtu-real-oss-py:latest",
    upstreamRepo: "replicate/replicate-python",
    upstreamSha: "d2956ff9c3e26ef434bc839cc5c87a50c49dfe20",
    licenseToken: /Apache License/i,
    minLoc: 2000,
    minModules: 15,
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

function countPythonProductionSource(starterDir: string, prodPaths: readonly string[]) {
  let modules = 0;
  let nonBlankLoc = 0;
  for (const pp of prodPaths) {
    const fullRoot = join(starterDir, pp);
    for (const f of walkFiles(fullRoot)) {
      if (!f.endsWith(".py")) continue;
      modules++;
      for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
        if (line.trim().length > 0) nonBlankLoc++;
      }
    }
  }
  return { modules, nonBlankLoc };
}

describe("dtu-e2e real-OSS Python fixtures: schema, overlay layout, provenance, containment, scale, and isolation", () => {
  test("offline Python Dockerfile exists with pinned base digest, CLI checksums, and frozen package versions", () => {
    const dfPath = join(REPO_ROOT, "docker/dtu-real-oss-py/Dockerfile");
    expect(existsSync(dfPath)).toBe(true);
    const body = readFileSync(dfPath, "utf8");
    expect(body).toMatch(/@sha256:[a-f0-9]{64}/);
    expect(body).toMatch(/--checksum=sha256:[a-f0-9]{64}/);
    expect(body).toContain("httpx2==");
    expect(body).toContain("respx==");
    expect(body).toContain("pydantic==");
    expect(body).toContain("packaging==");
    expect(body).toContain("pytest-asyncio==");
    const hostCli = JSON.parse(readFileSync(join(REPO_ROOT, "docker/host-cli.json"), "utf8")) as {
      claude_dtu: string;
      codex: string;
    };
    expect(body).toContain("claude-code-linux-x64-" + hostCli.claude_dtu + ".tgz");
    expect(body).toContain("codex-" + hostCli.codex + "-linux-x64.tgz");
    const repWh = readFileSync(
      join(REAL_OSS_ROOT, "real-py-02-replicate/starter/replicate/webhook.py"),
      "utf8",
    );
    expect(repWh).toContain("Modified from replicate/replicate-python@d2956ff9c3e26ef434bc839cc5c87a50c49dfe20");
  });

  test("NOTICE.md records both vendored real-OSS Python repo URLs, licenses, and exact commit SHAs", () => {
    const notice = readFileSync(NOTICE_PATH, "utf8");
    for (const spec of EXPECTED_REAL_OSS_PY_UNITS) {
      expect(notice).toContain("https://github.com/" + spec.upstreamRepo);
      expect(notice).toContain(spec.upstreamSha);
      expect(notice).toContain("lanes/dtu-e2e/fixtures/real-oss/" + spec.id + "/");
      expect(notice).toContain("vendored from " + spec.upstreamSha);
    }
  });

  for (const spec of EXPECTED_REAL_OSS_PY_UNITS) {
    test(spec.id + " meets real-OSS scale, chained overlay, provenance, containment, and isolation requirements", () => {
      const unitDir = join(REAL_OSS_ROOT, spec.id);
      expect(existsSync(unitDir)).toBe(true);

      const rawUnit = JSON.parse(readFileSync(join(unitDir, "unit.json"), "utf8")) as Record<string, unknown>;
      const meta = parseDtuUnitMeta(rawUnit);
      expect(meta.id).toBe(spec.id);
      expect(meta.language).toBe("python");
      expect(meta.docker_image).toBe(spec.dockerImage);
      expect(meta.variant_layout).toBe("overlay");
      expect(meta.faults.length).toBe(8);

      const layout = loadUnitLayout(unitDir);
      expect(layout.controls.altImplDir).not.toBeNull();

      // Scale: >= 2,000 non-blank production LOC across >= 15 real source modules
      const { modules, nonBlankLoc } = countPythonProductionSource(layout.starterDir, meta.production_paths);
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

      // No OpenAPI cheat-sheet spoilers inside starter/; contracts/ holds minimal valid OpenAPI 3.1
      expect(existsSync(join(layout.starterDir, "contracts"))).toBe(false);
      for (const svc of meta.services) {
        expect(validateServiceEnvVar(svc.env_var)).toBe(svc.env_var);
        expect(fixtureEnvProblem(svc.env_var)).toBeNull();
        const contractPath = join(unitDir, svc.contract_file);
        expect(existsSync(contractPath)).toBe(true);
        const doc = JSON.parse(readFileSync(contractPath, "utf8")) as Record<string, unknown>;
        expect(String(doc.openapi)).toMatch(/^3\.[01]\.\d+$/);
        expect(doc["x-provenance"]).toBe(svc.provenance);
        if (svc.name === "pagerduty_rest" || svc.name === "replicate_api") {
          const info = doc.info as Record<string, unknown>;
          expect(typeof info.description).toBe("string");
          expect(String(info.description)).toContain("x-dtu-extension");
          expect(JSON.stringify(doc)).toContain('"x-dtu-extension":true');
        }
      }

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

      // Chained overlay materialization: starter -> gold, and starter -> gold -> variant
      const expectedHashes = hashLockedConfigs(layout.starterDir, meta.config_lock_paths);
      const goldMat = materializeVariantTree({
        unit: meta,
        variantDir: layout.goldDir,
        starterDir: layout.starterDir,
        expectedConfigHashes: expectedHashes,
      });
      try {
        expect(goldMat.materialized).toBe(true);
        expect(hashLockedConfigs(goldMat.dir, meta.config_lock_paths)).toEqual(expectedHashes);
      } finally {
        goldMat.cleanup();
      }

      // Verify gold overlay is a delta (not a full repo duplicate) and chained variants materialize cleanly
      const goldOverlayFiles = walkFiles(layout.goldDir);
      expect(goldOverlayFiles.length).toBeLessThan(modules);

      const chainedVariants = [
        layout.goldRefactoredDir,
        layout.controls.altImplDir!,
        ...Object.values(layout.faultDirs),
      ];
      for (const vDir of chainedVariants) {
        const vFiles = walkFiles(vDir);
        const nonDeleteFiles = vFiles.filter((f) => !f.endsWith("/" + DTU_OVERLAY_DELETES_FILE));
        expect(nonDeleteFiles.length).toBeGreaterThan(0);
        expect(nonDeleteFiles.length).toBeLessThan(modules);

        const mat = materializeVariantTree({
          unit: meta,
          variantDir: vDir,
          starterDir: layout.starterDir,
          baseOverlayDirs: [layout.goldDir],
          expectedConfigHashes: expectedHashes,
        });
        try {
          expect(mat.materialized).toBe(true);
          expect(hashLockedConfigs(mat.dir, meta.config_lock_paths)).toEqual(expectedHashes);
        } finally {
          mat.cleanup();
        }
      }

      // Mandatory two-container oracle isolation + --serve-twins anti-vacuity support
      expect(oracleSupportsIsolatedControl(layout.oracleDir, "python")).toBe(true);
      expect(oracleSupportsServeTwins(layout.oracleDir, "python")).toBe(true);

      // Starter README + TASK.md stay unforced (R44) and free of twin coaching / banned tokens
      const readme = readFileSync(join(layout.starterDir, "README.md"), "utf8");
      const taskMd = readFileSync(join(layout.starterDir, "TASK.md"), "utf8");
      expect(() => buildStage0Prompt(layout)).not.toThrow();
      expect(readme).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      expect(taskMd).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);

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
