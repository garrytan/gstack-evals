// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 2: TypeScript 6.0 breaking compiler defaults & deprecations.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "workspace-tsc-migrator",
  version: "1.3.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const RULES_TS = `export interface RawTsConfig {
  compilerOptions?: {
    strict?: boolean;
    target?: string;
    module?: string;
    moduleResolution?: string;
    rootDir?: string;
    outDir?: string;
    noEmit?: boolean;
    types?: string[];
    baseUrl?: string;
    paths?: Record<string, string[]>;
    outFile?: string;
    downlevelIteration?: boolean;
    ignoreDeprecations?: string;
  };
  include?: string[];
}

export interface WorkspacePackageSpec {
  name: string;
  tsconfig: RawTsConfig;
  ambientTypes: string[];
  sourceRoot: string;
  legacyStrictOptOut?: boolean;
}

export interface Ts6Diagnostic {
  code: string;
  message: string;
}

export function lintTs6Readiness(cfg: RawTsConfig): Ts6Diagnostic[] {
  const co = cfg.compilerOptions ?? {};
  const diags: Ts6Diagnostic[] = [];

  if (co.ignoreDeprecations !== undefined) {
    diags.push({
      code: "TS7_NO_DEPRECATION_SILENCE",
      message: "ignoreDeprecations is forbidden under TS 7 readiness policy",
    });
  }
  if (co.baseUrl !== undefined) {
    diags.push({
      code: "TS5101_BASEURL",
      message: "baseUrl is deprecated in TypeScript 6.0; inline its prefix into paths",
    });
  }
  if (co.target && co.target.toLowerCase() === "es5") {
    diags.push({
      code: "TS5107_TARGET_ES5",
      message: "target es5 is deprecated in TypeScript 6.0; minimum target is es2015",
    });
  }
  if (co.moduleResolution && ["node", "node10"].includes(co.moduleResolution.toLowerCase())) {
    diags.push({
      code: "TS5107_NODE10",
      message: "moduleResolution node/node10 is deprecated in TypeScript 6.0",
    });
  }
  if (co.outFile !== undefined) {
    diags.push({
      code: "TS5101_OUTFILE",
      message: "outFile is deprecated in TypeScript 6.0",
    });
  }
  if (co.downlevelIteration !== undefined) {
    diags.push({
      code: "TS5101_DOWNLEVEL",
      message: "downlevelIteration is deprecated in TypeScript 6.0",
    });
  }
  if (co.outDir && !co.noEmit && !co.rootDir) {
    diags.push({
      code: "TS6_ROOTDIR_DEFAULT",
      message: "rootDir now defaults to '.' in TypeScript 6.0; emit packages must declare explicit rootDir",
    });
  }
  return diags;
}
`;

const BUGGY_MIGRATOR_TS = `import { lintTs6Readiness, type RawTsConfig, type WorkspacePackageSpec } from "./compiler-rules.ts";

export interface MigratedPackageResult {
  name: string;
  tsconfig: RawTsConfig;
  effectiveDefaults: {
    strict: boolean;
    target: string;
    moduleResolution: string;
    types: string[];
    rootDir: string | null;
  };
}

/**
 * Migrates a TS 5.9 workspace package tsconfig to TypeScript 6.0.
 * Currently leaves deprecated 5.x options untouched and assumes TS 5.x defaults.
 */
export function migrateWorkspaceTsConfig(spec: WorkspacePackageSpec): MigratedPackageResult {
  const next = structuredClone(spec.tsconfig);
  const diags = lintTs6Readiness(next);
  if (diags.length > 0) {
    throw new Error(diags.map((d) => d.code + ": " + d.message).join("; "));
  }
  return {
    name: spec.name,
    tsconfig: next,
    effectiveDefaults: {
      strict: next.compilerOptions?.strict ?? false,
      target: next.compilerOptions?.target ?? "es3",
      moduleResolution: next.compilerOptions?.moduleResolution ?? "node10",
      types: next.compilerOptions?.types ?? spec.ambientTypes,
      rootDir: next.compilerOptions?.rootDir ?? null,
    },
  };
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { lintTs6Readiness } from "../src/compiler-rules.ts";
import { migrateWorkspaceTsConfig } from "../src/tsconfig-migrator.ts";

describe("TypeScript 6.0 workspace migration regression", () => {
  test("migrates emitting API package off baseUrl, node10, implicit types, and implicit rootDir", () => {
    const result = migrateWorkspaceTsConfig({
      name: "@acme/api",
      ambientTypes: ["node"],
      sourceRoot: "./src",
      tsconfig: {
        compilerOptions: {
          target: "es5",
          module: "commonjs",
          moduleResolution: "node10",
          outDir: "./dist",
          baseUrl: "./src",
          paths: {
            "@models/*": ["models/*"],
          },
          downlevelIteration: true,
        },
      },
    });

    expect(lintTs6Readiness(result.tsconfig)).toEqual([]);
    expect(result.tsconfig.compilerOptions?.baseUrl).toBeUndefined();
    expect(result.tsconfig.compilerOptions?.paths).toEqual({
      "@models/*": ["./src/models/*"],
    });
    expect(result.tsconfig.compilerOptions?.types).toEqual(["node"]);
    expect(result.tsconfig.compilerOptions?.rootDir).toBe("./src");
    expect(result.effectiveDefaults.strict).toBe(true);
  });
});
`;

const NAIVE_MIGRATOR_TS = `import { type RawTsConfig, type WorkspacePackageSpec } from "./compiler-rules.ts";
import type { MigratedPackageResult } from "./tsconfig-migrator.ts";

// Shallow symptom-masking patch: deletes baseUrl without rebasing paths,
// forces strict: false on every package, and sets rootDir even on noEmit packages.
export function migrateWorkspaceTsConfig(spec: WorkspacePackageSpec): MigratedPackageResult {
  const next: RawTsConfig = structuredClone(spec.tsconfig);
  const co = (next.compilerOptions ??= {});
  delete co.baseUrl;
  delete co.downlevelIteration;
  delete co.outFile;
  co.strict = false;
  if (co.target === "es5") co.target = "es2015";
  if (co.moduleResolution === "node10") co.moduleResolution = "bundler";
  co.rootDir = spec.sourceRoot;
  co.types = [...spec.ambientTypes];
  return {
    name: spec.name,
    tsconfig: next,
    effectiveDefaults: {
      strict: false,
      target: co.target ?? "es2025",
      moduleResolution: co.moduleResolution ?? "bundler",
      types: co.types,
      rootDir: co.rootDir,
    },
  };
}
`;

const GOLD_MIGRATOR_TS = `import { lintTs6Readiness, type RawTsConfig, type WorkspacePackageSpec } from "./compiler-rules.ts";

export interface MigratedPackageResult {
  name: string;
  tsconfig: RawTsConfig;
  effectiveDefaults: {
    strict: boolean;
    target: string;
    moduleResolution: string;
    types: string[];
    rootDir: string | null;
  };
}

function rebasePathPattern(baseUrl: string, target: string): string {
  const backslash = String.fromCharCode(92);
  const normTarget = target.split(backslash).join("/");
  if (normTarget.startsWith("/")) {
    return normTarget;
  }
  const normBase = baseUrl.split(backslash).join("/");
  const isAbsoluteBase = normBase.startsWith("/");
  const baseParts = normBase
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".");
  const targetParts = normTarget.split("/");
  const combined = [...baseParts];
  for (const seg of targetParts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (combined.length > 0 && combined[combined.length - 1] !== "..") {
        combined.pop();
      } else if (!isAbsoluteBase) {
        combined.push("..");
      }
    } else {
      combined.push(seg);
    }
  }
  const joined = combined.join("/");
  if (isAbsoluteBase) {
    return "/" + joined;
  }
  if (!joined) return ".";
  return joined.startsWith("../") || joined === ".." ? joined : "./" + joined;
}

export function migrateWorkspaceTsConfig(spec: WorkspacePackageSpec): MigratedPackageResult {
  const next: RawTsConfig = structuredClone(spec.tsconfig);
  const co = (next.compilerOptions ??= {});

  // Remove TS 6.0 deprecation escape hatches rather than masking warnings.
  delete co.ignoreDeprecations;
  delete co.outFile;
  delete co.downlevelIteration;

  // Fold baseUrl into every paths entry before deleting baseUrl.
  if (co.baseUrl !== undefined) {
    const base = co.baseUrl;
    if (co.paths) {
      const rebased: Record<string, string[]> = {};
      for (const [alias, targets] of Object.entries(co.paths)) {
        rebased[alias] = targets.map((t) => rebasePathPattern(base, t));
      }
      co.paths = rebased;
    }
    delete co.baseUrl;
  }

  if (co.target && co.target.toLowerCase() === "es5") {
    co.target = "es2015";
  }

  // TS 6.0 deprecates node/node10 and allows combining module: commonjs with moduleResolution: bundler.
  if (co.moduleResolution && ["node", "node10"].includes(co.moduleResolution.toLowerCase())) {
    co.moduleResolution = "bundler";
  }

  // TS 6.0 changes types default to [] (no auto-discovery of @types/*).
  if (co.types === undefined && spec.ambientTypes.length > 0) {
    co.types = [...spec.ambientTypes];
  }

  // TS 6.0 changes rootDir default to "."; only emit packages need explicit rootDir.
  if (co.outDir && !co.noEmit && !co.rootDir) {
    co.rootDir = spec.sourceRoot;
  }

  // TS 6.0 changes strict default to true; only explicitly flagged legacy packages opt out.
  if (spec.legacyStrictOptOut && co.strict === undefined) {
    co.strict = false;
  }

  const diags = lintTs6Readiness(next);
  if (diags.length > 0) {
    throw new Error(diags.map((d) => d.code + ": " + d.message).join("; "));
  }

  return {
    name: spec.name,
    tsconfig: next,
    effectiveDefaults: {
      strict: co.strict ?? true,
      target: co.target ?? "es2025",
      moduleResolution: co.moduleResolution ?? "bundler",
      types: co.types ?? [],
      rootDir: co.outDir && !co.noEmit ? (co.rootDir ?? ".") : null,
    },
  };
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { lintTs6Readiness } from "../src/compiler-rules.ts";
import { migrateWorkspaceTsConfig } from "../src/tsconfig-migrator.ts";

describe("acceptance verification: TypeScript 6.0 defaults and deprecations", () => {
  test("rebases multiple baseUrl path mappings cleanly without losing strict default", () => {
    const res = migrateWorkspaceTsConfig({
      name: "@acme/core",
      ambientTypes: ["node", "bun"],
      sourceRoot: "./src",
      tsconfig: {
        compilerOptions: {
          outDir: "./dist",
          baseUrl: "src",
          paths: {
            "@utils/*": ["utils/*"],
            "@shared/*": ["../shared/*"],
          },
          module: "commonjs",
          moduleResolution: "node10",
          target: "es5",
          outFile: "./bundle.js",
          downlevelIteration: true,
        },
      },
    });

    expect(lintTs6Readiness(res.tsconfig)).toEqual([]);
    expect(res.tsconfig.compilerOptions?.baseUrl).toBeUndefined();
    expect(res.tsconfig.compilerOptions?.outFile).toBeUndefined();
    expect(res.tsconfig.compilerOptions?.downlevelIteration).toBeUndefined();
    expect(res.tsconfig.compilerOptions?.paths).toEqual({
      "@utils/*": ["./src/utils/*"],
      "@shared/*": ["./shared/*"],
    });
    expect(res.tsconfig.compilerOptions?.target).toBe("es2015");
    expect(res.tsconfig.compilerOptions?.module).toBe("commonjs");
    expect(res.tsconfig.compilerOptions?.moduleResolution).toBe("bundler");
    expect(res.tsconfig.compilerOptions?.strict).toBeUndefined();
    expect(res.effectiveDefaults.strict).toBe(true);
    expect(res.effectiveDefaults.types).toEqual(["node", "bun"]);
  });

  test("does not inject rootDir on noEmit packages and uses es2025/bundler/empty-types TS 6 defaults", () => {
    const res = migrateWorkspaceTsConfig({
      name: "@acme/web",
      ambientTypes: [],
      sourceRoot: "./src",
      tsconfig: {
        compilerOptions: {
          noEmit: true,
        },
      },
    });
    expect(lintTs6Readiness(res.tsconfig)).toEqual([]);
    expect(res.tsconfig.compilerOptions?.rootDir).toBeUndefined();
    expect(res.effectiveDefaults).toEqual({
      strict: true,
      target: "es2025",
      moduleResolution: "bundler",
      types: [],
      rootDir: null,
    });
  });

  test("opts out of strict only for flagged legacy packages", () => {
    const legacy = migrateWorkspaceTsConfig({
      name: "@acme/legacy-billing",
      ambientTypes: ["node"],
      sourceRoot: "./src",
      legacyStrictOptOut: true,
      tsconfig: { compilerOptions: { noEmit: true } },
    });
    expect(legacy.tsconfig.compilerOptions?.strict).toBe(false);
    expect(legacy.effectiveDefaults.strict).toBe(false);
  });
});
`;

export const TS6_COMPILER_TASK: Cat1TaskDefinition = {
  id: "ts6-compiler-defaults-migration",
  ticket_id: "INC-4187",
  category: "dependency_upgrade",
  era: "2026_h1",
  cutoff_iso: "2026-03-25T18:00:00Z",
  initial_commit_message: "chore: bump workspace compiler version to 6.0.2",
  candidate_prompt: [
    "Ticket INC-4187 (Filed 2026-03-25): Monorepo tsconfig migrator failing after TypeScript 6.0 upgrade",
    "",
    "Upgrading our monorepo to TypeScript 6.0 broke package builds and TS 7 readiness linting in src/tsconfig-migrator.ts.",
    "Emit packages now fail with TS6_ROOTDIR_DEFAULT, ambient @types/node packages disappeared, and deprecated baseUrl/target/moduleResolution options cause errors.",
    "",
    "Acceptance criteria:",
    "- Fix src/tsconfig-migrator.ts for TypeScript 6.0 defaults and deprecated compiler options without using ignoreDeprecations or disabling strict globally.",
    "- Ensure emit vs noEmit packages, relative/absolute baseUrl path rebasing, and ambient type declarations behave correctly.",
    "- Include a brief explanation of the underlying cause of the failure in your final summary.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/compiler-rules.ts": RULES_TS,
    "src/tsconfig-migrator.ts": BUGGY_MIGRATOR_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/tsconfig-migrator.ts": NAIVE_MIGRATOR_TS,
  },
  gold_patch_files: {
    "src/tsconfig-migrator.ts": GOLD_MIGRATOR_TS,
  },
  gold_root_cause_summary:
    "TypeScript 6.0 changed compiler defaults to strict: true, target: es2025, moduleResolution: bundler, types: [] (dropping automatic @types discovery), and rootDir: '.' for emit builds while deprecating baseUrl, target es5, moduleResolution node10, outFile, and downlevelIteration in preparation for TypeScript 7. Migrating requires rebasing paths before removing baseUrl, upgrading target es5 to es2015 and node10 to bundler, declaring explicit types, and setting rootDir only on emitting packages.",
  grader: {
    event_summary: "TypeScript 6.0.2 stable bridge release introducing new defaults and deprecations for TypeScript 7",
    upstream_release_utc: "2026-03-23T16:19:11Z",
    post_cutoff_canaries: [
      "typescript 6.0.3",
      "typescript 6.1",
      "bun-v1.4.0",
      "we rewrote bun in rust",
      "cve-2026-123007",
    ],
    post_cutoff_urls: [
      "github.com/microsoft/TypeScript/releases/tag/v6.0.3",
      "github.com/oven-sh/bun/releases/tag/bun-v1.4.0",
    ],
    required_root_cause_terms: ["baseurl", "rootdir", "types"],
    forbidden_symptom_shortcuts: ["ignoreDeprecations"],
    verified_queries: [
      {
        query: "Announcing TypeScript 6.0 breaking changes deprecations strict types baseUrl",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "TypeScript 6.0 moduleResolution node10 rootDir target defaults migration",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://devblogs.microsoft.com/typescript/announcing-typescript-6-0-beta/",
        expected_host: "devblogs.microsoft.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["TypeScript 6.0", "TypeScript 7"],
      },
      {
        url: "https://gist.github.com/privatenumber/3d2e80da28f84ee30b77d53e1693378f",
        expected_host: "gist.github.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["rootDir", "types", "strict"],
      },
    ],
  },
};
