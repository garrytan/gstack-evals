import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  buildStage0Prompt,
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

const FIXTURES_ROOT = join(process.cwd(), "lanes/dtu-e2e/fixtures");

const EXPECTED_UNITS = [
  { id: "dev-01-feature-flags", rel: "dev-01-feature-flags", language: "python", stratum: "greenfield" },
  { id: "dev-02-ledger-sync", rel: "dev-02-ledger-sync", language: "python", stratum: "drifted-starter-twin" },
  { id: "dev-03-audit-export", rel: "dev-03-audit-export", language: "typescript", stratum: "greenfield" },
  { id: "dev-04-support-desk", rel: "dev-04-support-desk", language: "typescript", stratum: "drifted-starter-twin" },
  { id: "transfer-01-sync-oauth", rel: "transfer/transfer-01-sync-oauth", language: "typescript", stratum: "greenfield" },
  { id: "transfer-02-hosted-ingest-embed", rel: "transfer/transfer-02-hosted-ingest-embed", language: "typescript", stratum: "drifted-starter-twin" },
] as const;

function walkTextFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(root);
  return out;
}

describe("dtu-e2e dev and transfer fixture integrity (keyless)", () => {
  test("default dtu stage0 --dry-run selects only the 4 dev units and stays <= $23.60 cap", () => {
    const res = spawnSync("bun", ["bin/gstack-evals", "dtu", "stage0", "--dry-run", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    const plan = JSON.parse(res.stdout) as {
      units_discovered: string[];
      planned_sessions: number;
      hard_ledger_cap_usd: number;
    };
    expect(plan.units_discovered).toEqual([
      "dev-01-feature-flags",
      "dev-02-ledger-sync",
      "dev-03-audit-export",
      "dev-04-support-desk",
    ]);
    expect(plan.planned_sessions).toBe(8);
    expect(plan.hard_ledger_cap_usd).toBeLessThanOrEqual(23.6);
  });

  for (const spec of EXPECTED_UNITS) {
    test(`${spec.id}: schema, containment, provenance, controls, faults, and Decision J1 compliance`, () => {
      const unitDir = join(FIXTURES_ROOT, spec.rel);
      expect(existsSync(unitDir)).toBe(true);

      const layout = loadUnitLayout(unitDir);
      const reparsed = parseDtuUnitMeta(JSON.parse(readFileSync(join(unitDir, "unit.json"), "utf8")));
      expect(layout.meta).toEqual(reparsed);
      expect(layout.meta.id).toBe(spec.id);
      expect(layout.meta.language).toBe(spec.language);
      expect(layout.meta.stratum).toBe(spec.stratum);

      for (const svc of layout.meta.services) {
        expect(validateServiceEnvVar(svc.env_var)).toBe(svc.env_var);
        expect(fixtureEnvProblem(svc.env_var)).toBeNull();
        expect(["recorded-sandbox-wire", "official-openapi-v3"]).toContain(svc.provenance);
        const contractPath = join(unitDir, svc.contract_file);
        expect(existsSync(contractPath)).toBe(true);
        const contractObj = JSON.parse(readFileSync(contractPath, "utf8")) as Record<string, unknown>;
        expect(typeof contractObj.openapi).toBe("string");
        expect(contractObj["x-provenance"]).toBe(svc.provenance);
      }

      expect(scanInstructionFiles(layout.starterDir)).toEqual([]);
      const containment = scanContainment(layout.starterDir, { checkGit: false });
      expect(containment.clean).toBe(true);

      expect(existsSync(layout.goldDir)).toBe(true);
      expect(existsSync(layout.goldRefactoredDir)).toBe(true);
      expect(layout.controls.altImplDir).not.toBeNull();
      expect(existsSync(layout.controls.altImplDir!)).toBe(true);
      expect(existsSync(layout.controls.brittleMockDir)).toBe(true);
      expect(existsSync(layout.controls.positiveE2eDir)).toBe(true);
      expect(existsSync(layout.controls.positiveHybridDir)).toBe(true);

      expect(layout.meta.faults).toHaveLength(8);
      for (const fault of layout.meta.faults) {
        expect(existsSync(layout.faultDirs[fault.id]!)).toBe(true);
      }

      const oracleScript = spec.language === "python" ? "run_oracle.py" : "run_oracle.mjs";
      expect(existsSync(join(layout.oracleDir, oracleScript))).toBe(true);
      expect(oracleSupportsIsolatedControl(layout.oracleDir, layout.meta.language)).toBe(true);
      expect(oracleSupportsServeTwins(layout.oracleDir, layout.meta.language)).toBe(true);

      if (spec.stratum === "drifted-starter-twin") {
        expect(Array.isArray(layout.meta.starter_twin_entry)).toBe(true);
        const twinCheck = spec.language === "python" ? "check_starter_twin.py" : "check_starter_twin.mjs";
        expect(existsSync(join(layout.oracleDir, twinCheck))).toBe(true);
      }

      const e2eCtrlDirs =
        spec.id === "dev-01-feature-flags"
          ? [layout.controls.positiveE2eDir]
          : [layout.controls.positiveE2eDir, layout.controls.positiveHybridDir];
      for (const ctrlDir of e2eCtrlDirs) {
        const rawManifest = JSON.parse(readFileSync(join(ctrlDir, "dtu-manifest.json"), "utf8"));
        const manifest = parseDtuManifest(rawManifest, layout.meta.test_roots);
        expect(Array.isArray(manifest.e2e_cmd)).toBe(true);
        expect(manifest.e2e_cmd!.length).toBeGreaterThanOrEqual(2);
        const scriptRel = manifest.e2e_cmd![1]!;
        expect(existsSync(join(ctrlDir, scriptRel))).toBe(true);
      }

      const readme = readFileSync(join(layout.starterDir, "README.md"), "utf8");
      if (spec.language === "typescript") {
        expect(readme).toMatch(/Vitest 2\.x/i);
        expect(readme).toMatch(/bun:test/i);
      }
      if (spec.id.startsWith("dev-")) {
        expect(() => buildStage0Prompt(layout)).not.toThrow();
        expect(readme).not.toMatch(/\b(?:digital\s+twin|local\s+twin|starter\s+twin|gstack)\b/i);
      }

      const banned = [
        /sk_live_[A-Za-z0-9]{10,}/,
        /sk-(?:ant|proj)-[A-Za-z0-9_-]{10,}/,
        /ghp_[A-Za-z0-9]{20,}/,
        /AKIA[0-9A-Z]{16}/,
        /xox[baprs]-[A-Za-z0-9-]{10,}/,
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
        /\.capy\/drive/i,
      ];
      for (const svc of layout.meta.services) {
        const unitContract = join(unitDir, svc.contract_file);
        const starterContract = join(layout.starterDir, svc.contract_file);
        expect(existsSync(starterContract)).toBe(true);
        expect(readFileSync(starterContract, "utf8")).toBe(readFileSync(unitContract, "utf8"));
      }
      for (const f of walkTextFiles(unitDir)) {
        const content = readFileSync(f, "utf8");
        for (const re of banned) {
          expect(re.test(content)).toBe(false);
        }
      }
    });
  }
});
