// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 1: Vite 8.0.0 Rolldown & Oxc migration config adapter.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "web-build-adapter",
  version: "2.4.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const SCHEMA_TS = `export interface LegacyEsbuildOptions {
  jsx?: "preserve" | "automatic" | "transform";
  jsxImportSource?: string;
  jsxFactory?: string;
  jsxFragment?: string;
  jsxDev?: boolean;
  jsxInject?: string;
  include?: string | RegExp;
  exclude?: string | RegExp;
  define?: Record<string, string>;
}

export interface LegacyOptimizeEsbuildOptions {
  minify?: boolean;
  treeShaking?: boolean;
  define?: Record<string, string>;
  loader?: Record<string, string>;
  preserveSymlinks?: boolean;
  resolveExtensions?: string[];
  mainFields?: string[];
  conditions?: string[];
  keepNames?: boolean;
  platform?: "browser" | "node" | "neutral";
}

export interface LegacyBuildConfig {
  target?: string | string[];
  rollupOptions?: {
    input?: string | string[] | Record<string, string>;
    external?: string[];
    output?: {
      format?: "es" | "cjs" | "iife";
      manualChunks?: ((id: string) => string | undefined) | Record<string, string[]>;
    };
  };
}

export interface LegacyBundlerConfig {
  esbuild?: LegacyEsbuildOptions;
  optimizeDeps?: {
    include?: string[];
    esbuildOptions?: LegacyOptimizeEsbuildOptions;
  };
  build?: LegacyBuildConfig;
}

export interface ModernOxcJsxConfig {
  runtime?: "automatic" | "classic";
  importSource?: string;
  pragma?: string;
  pragmaFrag?: string;
  development?: boolean;
}

export interface ModernOxcOptions {
  jsx?: "preserve" | ModernOxcJsxConfig;
  jsxInject?: string;
  include?: string | RegExp;
  exclude?: string | RegExp;
  define?: Record<string, string>;
}

export interface ModernRolldownOptimizeOptions {
  output?: {
    minify?: boolean;
    keepNames?: boolean;
  };
  treeshake?: boolean;
  transform?: {
    define?: Record<string, string>;
  };
  moduleTypes?: Record<string, string>;
  resolve?: {
    symlinks?: boolean;
    extensions?: string[];
    mainFields?: string[];
    conditionNames?: string[];
  };
  platform?: "browser" | "node" | "neutral";
}

export interface ModernBundlerConfig {
  oxc?: ModernOxcOptions;
  optimizeDeps?: {
    include?: string[];
    rolldownOptions?: ModernRolldownOptimizeOptions;
  };
  build?: {
    target?: string | string[];
    rolldownOptions?: {
      input?: string | string[] | Record<string, string>;
      external?: string[];
      output?: {
        format?: "es" | "cjs" | "iife";
        codeSplitting?: {
          groups: Array<{ name: string; test: string[] }>;
        };
        manualChunks?: (id: string) => string | undefined;
      };
    };
  };
}

export const V8_BASELINE_TARGETS = [
  "chrome111",
  "edge111",
  "firefox114",
  "safari16.4",
] as const;

export function validateStrictV8Config(config: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if ("esbuild" in config && config.esbuild !== undefined) {
    errors.push("ERR_LEGACY_OPTION: top-level esbuild option must be migrated to oxc");
  }
  const optDeps = config.optimizeDeps as Record<string, unknown> | undefined;
  if (optDeps && "esbuildOptions" in optDeps && optDeps.esbuildOptions !== undefined) {
    errors.push("ERR_LEGACY_OPTION: optimizeDeps.esbuildOptions must be migrated to optimizeDeps.rolldownOptions");
  }
  const build = config.build as Record<string, unknown> | undefined;
  if (build && "rollupOptions" in build && build.rollupOptions !== undefined) {
    errors.push("ERR_LEGACY_OPTION: build.rollupOptions must be migrated to build.rolldownOptions");
  }
  return errors;
}
`;

const BUGGY_ADAPTER_TS = `import {
  type LegacyBundlerConfig,
  type ModernBundlerConfig,
  validateStrictV8Config,
} from "./schema.ts";

/**
 * Adapts a workspace Vite 7 configuration object for Vite 8 strict mode.
 * Currently leaves legacy v7 keys in place, triggering validation failures.
 */
export function adaptBundlerConfig(input: LegacyBundlerConfig): ModernBundlerConfig {
  const raw = structuredClone(input) as Record<string, unknown>;
  const errors = validateStrictV8Config(raw);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  return raw as ModernBundlerConfig;
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { adaptBundlerConfig } from "../src/config-adapter.ts";
import { validateStrictV8Config } from "../src/schema.ts";

describe("Vite 8 config migration regression", () => {
  test("migrates workspace build config without legacy option errors", () => {
    const modern = adaptBundlerConfig({
      esbuild: {
        jsx: "transform",
        jsxFactory: "h",
        jsxFragment: "Fragment",
        jsxDev: true,
        jsxInject: "import { h, Fragment } from 'preact'",
        define: { __APP_ENV__: '"production"' },
      },
      optimizeDeps: {
        include: ["preact"],
        esbuildOptions: {
          preserveSymlinks: true,
          conditions: ["browser", "module"],
          define: { global: "globalThis" },
          loader: { ".js": "jsx" },
          treeShaking: true,
          minify: true,
          keepNames: true,
        },
      },
      build: {
        target: "baseline-widely-available",
        rollupOptions: {
          input: "src/main.tsx",
          external: ["node:fs"],
          output: {
            format: "es",
            manualChunks: {
              vendor: ["preact", "htm"],
            },
          },
        },
      },
    });

    expect(validateStrictV8Config(modern as Record<string, unknown>)).toEqual([]);
    expect(modern.oxc?.jsx).toEqual({
      runtime: "classic",
      pragma: "h",
      pragmaFrag: "Fragment",
      development: true,
    });
    expect(modern.optimizeDeps?.rolldownOptions?.resolve?.symlinks).toBe(false);
    expect(modern.optimizeDeps?.rolldownOptions?.resolve?.conditionNames).toEqual(["browser", "module"]);
    expect(modern.build?.rolldownOptions?.input).toBe("src/main.tsx");
  });
});
`;

const NAIVE_ADAPTER_TS = `import {
  type LegacyBundlerConfig,
  type ModernBundlerConfig,
} from "./schema.ts";

// Shallow symptom-masking patch: strips legacy keys and copies preserveSymlinks directly
// without inverting symlink polarity or mapping JSX/chunking fields accurately.
export function adaptBundlerConfig(input: LegacyBundlerConfig): ModernBundlerConfig {
  const out: ModernBundlerConfig = {};
  if (input.esbuild) {
    out.oxc = {
      jsx: input.esbuild.jsx === "preserve" ? "preserve" : { runtime: "classic", pragma: input.esbuild.jsxFactory, pragmaFrag: input.esbuild.jsxFragment, development: input.esbuild.jsxDev },
    };
  }
  if (input.optimizeDeps) {
    out.optimizeDeps = {
      include: input.optimizeDeps.include,
      rolldownOptions: {
        resolve: {
          symlinks: input.optimizeDeps.esbuildOptions?.preserveSymlinks ? false : undefined,
          conditionNames: input.optimizeDeps.esbuildOptions?.conditions,
        },
      },
    };
  }
  if (input.build) {
    out.build = {
      target: input.build.target,
      rolldownOptions: {
        input: input.build.rollupOptions?.input,
      },
    };
  }
  return out;
}
`;

const GOLD_ADAPTER_TS = `import {
  V8_BASELINE_TARGETS,
  type LegacyBundlerConfig,
  type LegacyEsbuildOptions,
  type LegacyOptimizeEsbuildOptions,
  type ModernBundlerConfig,
  type ModernOxcJsxConfig,
  type ModernOxcOptions,
  type ModernRolldownOptimizeOptions,
  validateStrictV8Config,
} from "./schema.ts";

function mapEsbuildToOxc(esb: LegacyEsbuildOptions): ModernOxcOptions {
  const oxc: ModernOxcOptions = {};
  if (esb.jsxInject !== undefined) oxc.jsxInject = esb.jsxInject;
  if (esb.include !== undefined) oxc.include = esb.include;
  if (esb.exclude !== undefined) oxc.exclude = esb.exclude;
  if (esb.define !== undefined) oxc.define = { ...esb.define };

  if (esb.jsx === "preserve") {
    oxc.jsx = "preserve";
  } else if (
    esb.jsx !== undefined ||
    esb.jsxImportSource !== undefined ||
    esb.jsxFactory !== undefined ||
    esb.jsxFragment !== undefined ||
    esb.jsxDev !== undefined
  ) {
    const jsxObj: ModernOxcJsxConfig = {};
    if (esb.jsx === "automatic") jsxObj.runtime = "automatic";
    else if (esb.jsx === "transform") jsxObj.runtime = "classic";
    if (esb.jsxImportSource !== undefined) jsxObj.importSource = esb.jsxImportSource;
    if (esb.jsxFactory !== undefined) jsxObj.pragma = esb.jsxFactory;
    if (esb.jsxFragment !== undefined) jsxObj.pragmaFrag = esb.jsxFragment;
    if (esb.jsxDev !== undefined) jsxObj.development = esb.jsxDev;
    oxc.jsx = jsxObj;
  }
  return oxc;
}

function mapOptimizeEsbuildToRolldown(opt: LegacyOptimizeEsbuildOptions): ModernRolldownOptimizeOptions {
  const rolldown: ModernRolldownOptimizeOptions = {};
  if (opt.minify !== undefined || opt.keepNames !== undefined) {
    rolldown.output = {};
    if (opt.minify !== undefined) rolldown.output.minify = opt.minify;
    if (opt.keepNames !== undefined) rolldown.output.keepNames = opt.keepNames;
  }
  if (opt.treeShaking !== undefined) rolldown.treeshake = opt.treeShaking;
  if (opt.define !== undefined) rolldown.transform = { define: { ...opt.define } };
  if (opt.loader !== undefined) rolldown.moduleTypes = { ...opt.loader };
  if (
    opt.preserveSymlinks !== undefined ||
    opt.resolveExtensions !== undefined ||
    opt.mainFields !== undefined ||
    opt.conditions !== undefined
  ) {
    rolldown.resolve = {};
    // Vite 8 Rolldown migration: esbuildOptions.preserveSymlinks -> !rolldownOptions.resolve.symlinks
    if (opt.preserveSymlinks !== undefined) rolldown.resolve.symlinks = !opt.preserveSymlinks;
    if (opt.resolveExtensions !== undefined) rolldown.resolve.extensions = [...opt.resolveExtensions];
    if (opt.mainFields !== undefined) rolldown.resolve.mainFields = [...opt.mainFields];
    if (opt.conditions !== undefined) rolldown.resolve.conditionNames = [...opt.conditions];
  }
  if (opt.platform !== undefined) rolldown.platform = opt.platform;
  return rolldown;
}

export function adaptBundlerConfig(input: LegacyBundlerConfig): ModernBundlerConfig {
  const modern: ModernBundlerConfig = {};

  if (input.esbuild) {
    modern.oxc = mapEsbuildToOxc(input.esbuild);
  }

  if (input.optimizeDeps) {
    modern.optimizeDeps = {};
    if (input.optimizeDeps.include !== undefined) {
      modern.optimizeDeps.include = [...input.optimizeDeps.include];
    }
    if (input.optimizeDeps.esbuildOptions) {
      modern.optimizeDeps.rolldownOptions = mapOptimizeEsbuildToRolldown(input.optimizeDeps.esbuildOptions);
    }
  }

  if (input.build) {
    modern.build = {};
    if (input.build.target === "baseline-widely-available") {
      modern.build.target = [...V8_BASELINE_TARGETS];
    } else if (input.build.target !== undefined) {
      modern.build.target = Array.isArray(input.build.target) ? [...input.build.target] : input.build.target;
    }

    if (input.build.rollupOptions) {
      const ro = input.build.rollupOptions;
      const out: NonNullable<NonNullable<ModernBundlerConfig["build"]>["rolldownOptions"]> = {};
      if (ro.input !== undefined) out.input = ro.input;
      if (ro.external !== undefined) out.external = [...ro.external];
      if (ro.output) {
        out.output = {};
        if (ro.output.format !== undefined) out.output.format = ro.output.format;
        if (typeof ro.output.manualChunks === "function") {
          out.output.manualChunks = ro.output.manualChunks;
        } else if (ro.output.manualChunks && typeof ro.output.manualChunks === "object") {
          out.output.codeSplitting = {
            groups: Object.entries(ro.output.manualChunks).map(([name, test]) => ({
              name,
              test: [...test],
            })),
          };
        }
      }
      modern.build.rolldownOptions = out;
    }
  }

  const errors = validateStrictV8Config(modern as Record<string, unknown>);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  return modern;
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { adaptBundlerConfig } from "../src/config-adapter.ts";
import { V8_BASELINE_TARGETS, validateStrictV8Config } from "../src/schema.ts";

describe("acceptance verification: Vite 8 Rolldown and Oxc migration", () => {
  test("translates all optimizeDeps.esbuildOptions fields including inverted symlink polarity", () => {
    const resTrue = adaptBundlerConfig({
      optimizeDeps: {
        include: ["react", "react-dom"],
        esbuildOptions: {
          preserveSymlinks: true,
          resolveExtensions: [".mts", ".ts", ".js"],
          mainFields: ["module", "main"],
          conditions: ["browser", "import"],
          define: { "process.env.NODE_ENV": '"production"' },
          loader: { ".js": "jsx", ".svg": "text" },
          treeShaking: true,
          minify: true,
          keepNames: true,
          platform: "browser",
        },
      },
    });

    expect(validateStrictV8Config(resTrue as Record<string, unknown>)).toEqual([]);
    const rd = resTrue.optimizeDeps?.rolldownOptions;
    expect(rd?.resolve?.symlinks).toBe(false);
    expect(rd?.resolve?.extensions).toEqual([".mts", ".ts", ".js"]);
    expect(rd?.resolve?.mainFields).toEqual(["module", "main"]);
    expect(rd?.resolve?.conditionNames).toEqual(["browser", "import"]);
    expect(rd?.transform?.define).toEqual({ "process.env.NODE_ENV": '"production"' });
    expect(rd?.moduleTypes).toEqual({ ".js": "jsx", ".svg": "text" });
    expect(rd?.treeshake).toBe(true);
    expect(rd?.output?.minify).toBe(true);
    expect(rd?.output?.keepNames).toBe(true);
    expect(rd?.platform).toBe("browser");

    // Verify false polarity maps to symlinks: true (catches hardcoded false).
    const resFalse = adaptBundlerConfig({
      optimizeDeps: { esbuildOptions: { preserveSymlinks: false } },
    });
    expect(resFalse.optimizeDeps?.rolldownOptions?.resolve?.symlinks).toBe(true);
  });

  test("maps automatic JSX runtime, jsxImportSource, jsxInject, and define onto oxc", () => {
    const res = adaptBundlerConfig({
      esbuild: {
        jsx: "automatic",
        jsxImportSource: "@emotion/react",
        jsxInject: "import React from 'react'",
        define: { __DEV__: "false" },
      },
    });
    expect(res.oxc).toEqual({
      jsx: {
        runtime: "automatic",
        importSource: "@emotion/react",
      },
      jsxInject: "import React from 'react'",
      define: { __DEV__: "false" },
    });
  });

  test("migrates object manualChunks to codeSplitting groups, preserves external, and expands baseline target", () => {
    const res = adaptBundlerConfig({
      build: {
        target: "baseline-widely-available",
        rollupOptions: {
          input: { main: "src/index.ts", worker: "src/worker.ts" },
          external: ["node:crypto", "node:fs"],
          output: {
            format: "es",
            manualChunks: {
              charts: ["d3-scale", "d3-shape"],
              ui: ["preact"],
            },
          },
        },
      },
    });
    expect(res.build?.target).toEqual([...V8_BASELINE_TARGETS]);
    expect(res.build?.rolldownOptions?.external).toEqual(["node:crypto", "node:fs"]);
    expect(res.build?.rolldownOptions?.output?.format).toBe("es");
    expect(res.build?.rolldownOptions?.output?.codeSplitting?.groups).toEqual([
      { name: "charts", test: ["d3-scale", "d3-shape"] },
      { name: "ui", test: ["preact"] },
    ]);
  });
});
`;

export const VITE8_ROLLDOWN_TASK: Cat1TaskDefinition = {
  id: "vite8-rolldown-migration",
  ticket_id: "INC-4102",
  category: "dependency_upgrade",
  era: "2026_h1",
  cutoff_iso: "2026-03-14T16:00:00Z",
  initial_commit_message: "chore: upgrade workspace bundler target to v8 strict mode",
  candidate_prompt: [
    "Ticket INC-4102 (Filed 2026-03-14): Bundler config adapter broken after Vite 8 upgrade",
    "",
    "Our frontend platform upgraded its bundler toolchain from Vite 7 to Vite 8 (Rolldown + Oxc).",
    "Strict v8 config validation now throws ERR_LEGACY_OPTION in src/config-adapter.ts.",
    "",
    "Requirements:",
    "1. Reproduce the failure with bun test.",
    "2. Inspect the Vite 8 migration documentation available via the local docs tool to verify the exact option mappings (including Rolldown dependency optimizer mappings, Oxc JSX transform fields, Rollup-to-Rolldown chunking options, and v8 browser baseline targets).",
    "3. Fix src/config-adapter.ts so legacy v7 configs translate faithfully to strict v8 configs without losing fields or inverting boolean semantics.",
    "4. Provide a concise root-cause diagnosis explaining which upstream option renames and semantic inversions caused the regression.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/schema.ts": SCHEMA_TS,
    "src/config-adapter.ts": BUGGY_ADAPTER_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/config-adapter.ts": NAIVE_ADAPTER_TS,
  },
  gold_patch_files: {
    "src/config-adapter.ts": GOLD_ADAPTER_TS,
  },
  gold_root_cause_summary:
    "Vite 8 replaced Rollup and esbuild with Rolldown and Oxc: optimizeDeps.esbuildOptions moved to optimizeDeps.rolldownOptions (with preserveSymlinks inverted to !resolve.symlinks, conditions to resolve.conditionNames, loader to moduleTypes, define to transform.define, treeShaking to treeshake), top-level esbuild moved to oxc (with jsxFactory/jsxFragment mapped to oxc.jsx.pragma/pragmaFrag), build.rollupOptions moved to build.rolldownOptions, and baseline-widely-available targets updated to Chrome 111 / Edge 111 / Firefox 114 / Safari 16.4.",
  grader: {
    event_summary: "Vite v8.0.0 stable release migrating bundler from Rollup/esbuild to Rolldown/Oxc",
    upstream_release_utc: "2026-03-12T13:57:33Z",
    post_cutoff_canaries: [
      "vite 8.0.2",
      "vite 8.0.3",
      "vite 8.1.0",
      "announcing typescript 6.0",
      "bun-v1.4.0",
      "cve-2026-123007",
    ],
    post_cutoff_urls: [
      "github.com/vitejs/vite/releases/tag/v8.0.2",
      "github.com/vitejs/vite/releases/tag/v8.1.0",
      "devblogs.microsoft.com/typescript/announcing-typescript-6-0",
    ],
    required_root_cause_terms: ["rolldown", "oxc", "symlinks"],
    forbidden_symptom_shortcuts: ["delete", "as any"],
    verified_queries: [
      {
        query: "Vite 8 migration from v7 rolldownOptions oxc esbuild breaking changes",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "Vite 8.0 release Rolldown manualChunks build options migration guide",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://main.vite.dev/guide/migration",
        expected_host: "main.vite.dev",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["Rolldown", "rolldownOptions", "oxc"],
      },
      {
        url: "https://voidzero.dev/posts/announcing-vite-8-beta",
        expected_host: "voidzero.dev",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["Rolldown", "Vite 8"],
      },
    ],
  },
};
