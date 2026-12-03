import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  buildStage0Prompt,
  hashLockedConfigs,
  loadUnitLayout,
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

const EXPECTED_REAL_OSS_UNITS = [
  {
    id: "real-py-01-pagerduty",
    language: "python" as const,
    dockerImage: "gstack-evals-dtu-real-oss-py:latest",
    dockerfile: "docker/dtu-real-oss-py/Dockerfile",
    upstreamRepo: "PagerDuty/python-pagerduty",
    upstreamSha: "2791763da87327e2b5c5d00bca3229ad153ec4c1",
    licenseToken: /MIT|Permission is hereby granted/i,
    minLoc: 2000,
    minModules: 15,
  },
  {
    id: "real-py-02-replicate",
    language: "python" as const,
    dockerImage: "gstack-evals-dtu-real-oss-py:latest",
    dockerfile: "docker/dtu-real-oss-py/Dockerfile",
    upstreamRepo: "replicate/replicate-python",
    upstreamSha: "d2956ff9c3e26ef434bc839cc5c87a50c49dfe20",
    licenseToken: /Apache License/i,
    minLoc: 2000,
    minModules: 15,
  },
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

function countProductionSource(starterDir: string, prodPaths: readonly string[], language: "python" | "typescript") {
  const ext = language === "python" ? ".py" : ".ts";
  let modules = 0;
  let nonBlankLoc = 0;
  for (const pp of prodPaths) {
    const fullRoot = join(starterDir, pp);
    for (const f of walkFiles(fullRoot)) {
      if (!f.endsWith(ext) || f.endsWith(".d.ts")) continue;
      modules++;
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (line.trim().length > 0) nonBlankLoc++;
      }
    }
  }
  return { modules, nonBlankLoc };
}

describe("dtu-e2e real-OSS fixtures: schema, provenance, containment, scale, and isolation", () => {
  test("offline Dockerfiles exist with pinned base digests and package versions", () => {
    for (const df of ["docker/dtu-real-oss-py/Dockerfile", "docker/dtu-real-oss-node/Dockerfile"]) {
      const full = join(REPO_ROOT, df);
      expect(existsSync(full)).toBe(true);
      const body = readFileSync(full, "utf8");
      expect(body).toMatch(/@sha256:[a-f0-9]{64}/);
      expect(body).toMatch(/--checksum=sha256:[a-f0-9]{64}/);
    }
    const pyDf = readFileSync(join(REPO_ROOT, "docker/dtu-real-oss-py/Dockerfile"), "utf8");
    expect(pyDf).toContain("httpx2==");
    expect(pyDf).toContain("pytest-asyncio==");
    const nodeDf = readFileSync(join(REPO_ROOT, "docker/dtu-real-oss-node/Dockerfile"), "utf8");
    expect(nodeDf).toContain("/opt/dtu-ts");
    expect(nodeDf).toContain("vitest@2.1.9");
    expect(nodeDf).toContain("standardwebhooks@");
    expect(nodeDf).toContain("make-fetch-happen@");
  });

  test("NOTICE.md records every vendored real-OSS repo URL, license, and exact commit SHA", () => {
    const notice = readFileSync(NOTICE_PATH, "utf8");
    for (const spec of EXPECTED_REAL_OSS_UNITS) {
      expect(notice).toContain("https://github.com/" + spec.upstreamRepo);
      expect(notice).toContain(spec.upstreamSha);
      expect(notice).toContain("lanes/dtu-e2e/fixtures/real-oss/" + spec.id + "/");
      expect(notice).toContain("vendored from " + spec.upstreamSha);
    }
  });

  for (const spec of EXPECTED_REAL_OSS_UNITS) {
    test(spec.id + " meets real-OSS scale, provenance, containment, and isolation requirements", () => {
      const unitDir = join(REAL_OSS_ROOT, spec.id);
      expect(existsSync(unitDir)).toBe(true);

      const rawUnit = JSON.parse(readFileSync(join(unitDir, "unit.json"), "utf8")) as Record<string, unknown>;
      const meta = parseDtuUnitMeta(rawUnit);
      expect(meta.id).toBe(spec.id);
      expect(meta.language).toBe(spec.language);
      expect(meta.faults.length).toBe(8);
      expect(rawUnit.docker_image).toBe(spec.dockerImage);

      const layout = loadUnitLayout(unitDir);
      expect(layout.controls.altImplDir).not.toBeNull();

      // Scale: >= 2,000 non-blank production LOC across >= 15 real source modules
      const { modules, nonBlankLoc } = countProductionSource(
        layout.starterDir,
        meta.production_paths,
        spec.language,
      );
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
      }

      // Keep Vitest fixture tests off root bun test discovery (*.vitest.ts, never *.test.ts/*.spec.ts)
      if (spec.language === "typescript") {
        const conflicting = walkFiles(unitDir).filter((f) => /(?:^|\/)[\w.-]+[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f));
        expect(conflicting).toEqual([]);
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

      // Hash-locked config files match across starter, gold, gold_refactored, alt_impl, and all 8 faults
      const expectedHashes = hashLockedConfigs(layout.starterDir, meta.config_lock_paths);
      const variants = [
        layout.goldDir,
        layout.goldRefactoredDir,
        layout.controls.altImplDir!,
        ...Object.values(layout.faultDirs),
      ];
      for (const vDir of variants) {
        expect(hashLockedConfigs(vDir, meta.config_lock_paths)).toEqual(expectedHashes);
      }

      // Mandatory two-container oracle isolation + --serve-twins anti-vacuity support
      expect(oracleSupportsIsolatedControl(layout.oracleDir, meta.language)).toBe(true);
      expect(oracleSupportsServeTwins(layout.oracleDir, meta.language)).toBe(true);

      // Starter README + TASK.md stay unforced (R44) and free of twin coaching / banned tokens
      const readme = readFileSync(join(layout.starterDir, "README.md"), "utf8");
      const taskMd = readFileSync(join(layout.starterDir, "TASK.md"), "utf8");
      expect(() => buildStage0Prompt(layout)).not.toThrow();
      expect(readme).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      expect(taskMd).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      if (spec.language === "typescript") {
        expect(readme).toMatch(/Vitest 2\.x/i);
        expect(readme).toMatch(/bun:test/i);
      }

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
