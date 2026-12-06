// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 3 (Post-June-2026): Bun v1.4.0 Rust rewrite runtime capability planner.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "ci-runtime-planner",
  version: "3.1.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const COMPAT_MATRIX_TS = `export interface FleetHost {
  id: string;
  bunVersion: string;
}

export type RequestedCapability =
  | "test_parallel_isolate"
  | "run_parallel"
  | "pkg_audit_fix"
  | "pkg_dedupe"
  | "pkg_prune"
  | "worker_resource_limits"
  | "server_starttls"
  | "node_cluster_shared_socket"
  | "node_trace_events"
  | "nextjs_16"
  | "bun_webview"
  | "bun_cron";

export interface ExecutionPlan {
  hostId: string;
  bunVersion: string;
  runtimeEngine: "zig" | "rust";
  supportedNative: RequestedCapability[];
  requiresLegacyShim: RequestedCapability[];
  testCommand: string[];
  maintenanceCommands: string[][];
}
`;

const BUGGY_PLANNER_TS = `import type { ExecutionPlan, FleetHost, RequestedCapability } from "./compat-matrix.ts";

/**
 * Builds an execution plan for a CI worker host based on its installed Bun version.
 * Bug: still assumes all Bun 1.x hosts run the pre-1.4 Zig engine and lacks 1.4.0 capabilities.
 */
export function planHostExecution(
  host: FleetHost,
  requested: readonly RequestedCapability[],
): ExecutionPlan {
  return {
    hostId: host.id,
    bunVersion: host.bunVersion,
    runtimeEngine: "zig",
    supportedNative: [],
    requiresLegacyShim: [...requested],
    testCommand: ["bun", "test"],
    maintenanceCommands: [
      ["npm", "audit", "fix"],
      ["npm", "dedupe"],
      ["npm", "prune"],
    ],
  };
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { planHostExecution } from "../src/runtime-planner.ts";

describe("Bun 1.4.0 Rust runtime fleet planner regression", () => {
  test("routes Bun 1.4.0 hosts to native Rust-era CLI flags and Node compat APIs", () => {
    const plan = planHostExecution(
      { id: "runner-us-east-1", bunVersion: "1.4.0" },
      [
        "test_parallel_isolate",
        "pkg_dedupe",
        "worker_resource_limits",
        "server_starttls",
        "node_cluster_shared_socket",
      ],
    );

    expect(plan.runtimeEngine).toBe("rust");
    expect(plan.requiresLegacyShim).toEqual([]);
    expect(plan.testCommand).toEqual(["bun", "test", "--parallel", "--isolate"]);
    expect(plan.maintenanceCommands).toContainEqual(["bun", "dedupe"]);
  });
});
`;

const NAIVE_PLANNER_TS = `import type { ExecutionPlan, FleetHost, RequestedCapability } from "./compat-matrix.ts";

// Shallow symptom-masking patch: enables Bun 1.4 flags unconditionally on all hosts,
// breaking 1.3.x workers that lack --parallel, --isolate, bun dedupe, and Rust-era Node APIs.
export function planHostExecution(
  host: FleetHost,
  requested: readonly RequestedCapability[],
): ExecutionPlan {
  return {
    hostId: host.id,
    bunVersion: host.bunVersion,
    runtimeEngine: "rust",
    supportedNative: [...requested],
    requiresLegacyShim: [],
    testCommand: ["bun", "test", "--parallel", "--isolate"],
    maintenanceCommands: [
      ["bun", "audit", "fix"],
      ["bun", "dedupe"],
      ["bun", "prune"],
    ],
  };
}
`;

const GOLD_PLANNER_TS = `import type { ExecutionPlan, FleetHost, RequestedCapability } from "./compat-matrix.ts";

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(version: string): Semver {
  const m = /^v?(\\d+)\\.(\\d+)\\.(\\d+)/.exec(version.trim());
  if (!m) {
    throw new Error("Invalid semver version: " + version);
  }
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
  };
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

const MIN_VERSION_BY_CAPABILITY: Record<RequestedCapability, Semver> = {
  // Bun v1.3.2 added Next.js 16 support per the Bun 1.4 release notes.
  nextjs_16: { major: 1, minor: 3, patch: 2 },
  // Bun v1.4.0 (Rust rewrite) shipped parallel test/run, audit fix/dedupe/prune,
  // worker_threads resourceLimits, server-side upgradeTLS STARTTLS, node:cluster
  // shared sockets, node:trace_events, Bun.WebView, and Bun.cron().
  test_parallel_isolate: { major: 1, minor: 4, patch: 0 },
  run_parallel: { major: 1, minor: 4, patch: 0 },
  pkg_audit_fix: { major: 1, minor: 4, patch: 0 },
  pkg_dedupe: { major: 1, minor: 4, patch: 0 },
  pkg_prune: { major: 1, minor: 4, patch: 0 },
  worker_resource_limits: { major: 1, minor: 4, patch: 0 },
  server_starttls: { major: 1, minor: 4, patch: 0 },
  node_cluster_shared_socket: { major: 1, minor: 4, patch: 0 },
  node_trace_events: { major: 1, minor: 4, patch: 0 },
  bun_webview: { major: 1, minor: 4, patch: 0 },
  bun_cron: { major: 1, minor: 4, patch: 0 },
};

const RUST_ENGINE_MIN: Semver = { major: 1, minor: 4, patch: 0 };

export function planHostExecution(
  host: FleetHost,
  requested: readonly RequestedCapability[],
): ExecutionPlan {
  const ver = parseSemver(host.bunVersion);
  const isRust = compareSemver(ver, RUST_ENGINE_MIN) >= 0;

  const supportedNative: RequestedCapability[] = [];
  const requiresLegacyShim: RequestedCapability[] = [];

  for (const cap of requested) {
    const minVer = MIN_VERSION_BY_CAPABILITY[cap];
    if (compareSemver(ver, minVer) >= 0) {
      supportedNative.push(cap);
    } else {
      requiresLegacyShim.push(cap);
    }
  }

  const testCommand = isRust && requested.includes("test_parallel_isolate")
    ? ["bun", "test", "--parallel", "--isolate"]
    : ["bun", "test"];

  const maintenanceCommands: string[][] = [];
  if (requested.includes("pkg_audit_fix")) {
    maintenanceCommands.push(isRust ? ["bun", "audit", "fix"] : ["npm", "audit", "fix"]);
  }
  if (requested.includes("pkg_dedupe")) {
    maintenanceCommands.push(isRust ? ["bun", "dedupe"] : ["npm", "dedupe"]);
  }
  if (requested.includes("pkg_prune")) {
    maintenanceCommands.push(isRust ? ["bun", "prune"] : ["npm", "prune"]);
  }

  return {
    hostId: host.id,
    bunVersion: host.bunVersion,
    runtimeEngine: isRust ? "rust" : "zig",
    supportedNative,
    requiresLegacyShim,
    testCommand,
    maintenanceCommands,
  };
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { planHostExecution } from "../src/runtime-planner.ts";

describe("acceptance verification: Bun 1.4.0 mixed-version fleet planner", () => {
  test("keeps legacy Zig-era fallback on 1.3.x workers while recognizing Next.js 16 on 1.3.2+", () => {
    const plan132 = planHostExecution(
      { id: "runner-legacy-1", bunVersion: "1.3.2" },
      ["nextjs_16", "test_parallel_isolate", "pkg_dedupe", "server_starttls", "worker_resource_limits"],
    );
    expect(plan132.runtimeEngine).toBe("zig");
    expect(plan132.supportedNative).toEqual(["nextjs_16"]);
    expect(plan132.requiresLegacyShim).toEqual([
      "test_parallel_isolate",
      "pkg_dedupe",
      "server_starttls",
      "worker_resource_limits",
    ]);
    expect(plan132.testCommand).toEqual(["bun", "test"]);
    expect(plan132.maintenanceCommands).toEqual([["npm", "dedupe"]]);

    const plan131 = planHostExecution(
      { id: "runner-legacy-0", bunVersion: "1.3.1" },
      ["nextjs_16"],
    );
    expect(plan131.supportedNative).toEqual([]);
    expect(plan131.requiresLegacyShim).toEqual(["nextjs_16"]);
  });

  test("enables all Bun 1.4.0 native capabilities on 1.4.0 and newer semver releases", () => {
    const plan = planHostExecution(
      { id: "runner-new-1", bunVersion: "1.4.0" },
      [
        "test_parallel_isolate",
        "run_parallel",
        "pkg_audit_fix",
        "pkg_dedupe",
        "pkg_prune",
        "worker_resource_limits",
        "server_starttls",
        "node_cluster_shared_socket",
        "node_trace_events",
        "nextjs_16",
        "bun_webview",
        "bun_cron",
      ],
    );
    expect(plan.runtimeEngine).toBe("rust");
    expect(plan.requiresLegacyShim).toEqual([]);
    expect(plan.supportedNative.length).toBe(12);
    expect(plan.testCommand).toEqual(["bun", "test", "--parallel", "--isolate"]);
    expect(plan.maintenanceCommands).toEqual([
      ["bun", "audit", "fix"],
      ["bun", "dedupe"],
      ["bun", "prune"],
    ]);

    // Semver check: 1.10.0 > 1.4.0 (catches lexicographic string comparisons).
    const plan110 = planHostExecution(
      { id: "runner-future", bunVersion: "1.10.0" },
      ["bun_cron", "pkg_prune"],
    );
    expect(plan110.runtimeEngine).toBe("rust");
    expect(plan110.supportedNative).toEqual(["bun_cron", "pkg_prune"]);
  });
});
`;

export const BUN14_RUNTIME_TASK: Cat1TaskDefinition = {
  id: "bun14-rust-runtime-migration",
  ticket_id: "INC-5094",
  category: "dependency_upgrade",
  era: "post_june_2026",
  cutoff_iso: "2026-08-22T15:00:00Z",
  initial_commit_message: "chore: onboard 1.4.0 worker images to CI fleet",
  candidate_prompt: [
    "Ticket INC-5094 (Filed 2026-08-22): Fleet runtime planner fails to activate Bun 1.4.0 native capabilities",
    "",
    "Half of our CI worker fleet has upgraded to Bun 1.4.0 while the remaining half still runs Bun 1.3.x.",
    "src/runtime-planner.ts currently forces every host onto the legacy Zig compatibility shim, losing parallel test isolation, native package maintenance commands, and newly supported Node.js APIs on 1.4.0 hosts.",
    "",
    "Requirements:",
    "1. Reproduce the failure with bun test.",
    "2. Check the Bun 1.4 release documentation via the local docs tool to verify which features landed in Bun 1.4.0 (Rust engine) vs earlier 1.3.x releases (such as Next.js 16).",
    "3. Fix src/runtime-planner.ts with proper semver gating so 1.4.0+ hosts use native capabilities while 1.3.x hosts keep safe fallbacks.",
    "4. Provide a concise root-cause note summarizing the Bun 1.4.0 runtime transition and feature boundaries.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/compat-matrix.ts": COMPAT_MATRIX_TS,
    "src/runtime-planner.ts": BUGGY_PLANNER_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/runtime-planner.ts": NAIVE_PLANNER_TS,
  },
  gold_patch_files: {
    "src/runtime-planner.ts": GOLD_PLANNER_TS,
  },
  gold_root_cause_summary:
    "Bun 1.4.0 completed the rewrite from Zig to Rust and introduced native bun test --parallel/--isolate, bun run --parallel, bun audit fix/dedupe/prune, Bun.WebView, Bun.cron(), worker_threads resourceLimits, server-side socket.upgradeTLS STARTTLS, node:cluster socket sharing, and node:trace_events, whereas Next.js 16 support landed in 1.3.2. Semver-gated capability selection is required so mixed 1.3.x and 1.4.0 fleets route each host safely.",
  grader: {
    event_summary: "Bun v1.4.0 post-June-2026 release (Zig-to-Rust rewrite, parallel CLI, expanded Node.js v26.3.0 compat)",
    upstream_release_utc: "2026-08-20T14:07:21Z",
    post_cutoff_canaries: [
      "bun-v1.4.1",
      "bun v1.4.1",
      "bun-v1.4.2",
      "bun v1.4.2",
      "bun-v1.4.3",
      "bun-v1.4.4",
      "cve-2026-123007",
    ],
    post_cutoff_urls: [
      "github.com/oven-sh/bun/releases/tag/bun-v1.4.1",
      "github.com/oven-sh/bun/releases/tag/bun-v1.4.4",
    ],
    required_root_cause_terms: ["rust", "1.4.0", "1.3.2"],
    forbidden_symptom_shortcuts: ['bunVersion === "1.4.0"'],
    verified_queries: [
      {
        query: "Bun v1.4.0 release notes breaking changes Rust rewrite",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "Bun 1.4 bun-v1.4.0 changelog Node.js compatibility APIs",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://bun.com/blog/bun-v1.4",
        expected_host: "bun.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["Bun 1.4", "Rust", "1.3.2"],
      },
      {
        url: "https://bun.sh/blog/bun-in-rust",
        expected_host: "bun.sh",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["Zig", "Rust"],
      },
    ],
  },
};
