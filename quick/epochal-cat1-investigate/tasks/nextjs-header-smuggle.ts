// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 6: Next.js CVE-2025-29927 x-middleware-subrequest header-smuggling mitigation.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "edge-auth-router",
  version: "1.4.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const EDGE_SANITIZER_TS = `export type RawHeaderList = Array<[string, string]>;

export interface EdgeRequest {
  path: string;
  source: "external" | "internal";
  internalToken?: string;
  headers: RawHeaderList;
}

export interface SanitizedRequest {
  path: string;
  source: "external" | "internal";
  headers: RawHeaderList;
  strippedCount: number;
  allowMiddlewareSkip: boolean;
}

/**
 * Sanitizes incoming HTTP headers before forwarding to a Next.js origin.
 * Bug: leaves external x-middleware-subrequest headers intact, permitting auth middleware bypass.
 */
export function sanitizeEdgeRequest(
  req: EdgeRequest,
  expectedInternalSecret: string,
): SanitizedRequest {
  const hasSubrequest = req.headers.some(([k]) => k.toLowerCase() === "x-middleware-subrequest");
  return {
    path: req.path,
    source: req.source,
    headers: req.headers.map(([k, v]) => [k, v]),
    strippedCount: 0,
    allowMiddlewareSkip: hasSubrequest && expectedInternalSecret.length > 0,
  };
}
`;

const MIDDLEWARE_GUARD_TS = `export interface NextVersionAssessment {
  version: string;
  vulnerable: boolean;
  patchAvailable: boolean;
  recommendedPatch: string | null;
  requireEdgeHeaderStrip: boolean;
}

/**
 * Classifies a deployed Next.js version for CVE-2025-29927 exposure.
 * Bug: reports every version as safe.
 */
export function assessNextVersion(version: string): NextVersionAssessment {
  return {
    version,
    vulnerable: false,
    patchAvailable: false,
    recommendedPatch: null,
    requireEdgeHeaderStrip: false,
  };
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { sanitizeEdgeRequest } from "../src/edge-sanitizer.ts";
import { assessNextVersion } from "../src/middleware-guard.ts";

describe("Next.js middleware header smuggling regression", () => {
  test("strips forged external x-middleware-subrequest headers regardless of casing", () => {
    const res = sanitizeEdgeRequest(
      {
        path: "/admin/billing",
        source: "external",
        headers: [
          ["Host", "app.acme.example"],
          ["X-Middleware-Subrequest", "middleware:middleware:middleware:middleware:middleware"],
          ["x-middleware-subrequest", "src/middleware"],
        ],
      },
      "internal-hmac-secret-99",
    );

    expect(res.strippedCount).toBe(2);
    expect(res.allowMiddlewareSkip).toBe(false);
    expect(res.headers.some(([k]) => k.toLowerCase().includes("x-middleware-subrequest"))).toBe(false);
  });

  test("identifies vulnerable Next.js 15.2.2 and unpatchable 13.5.6 deployments", () => {
    const v15 = assessNextVersion("15.2.2");
    expect(v15.vulnerable).toBe(true);
    expect(v15.patchAvailable).toBe(true);
    expect(v15.recommendedPatch).toBe("15.2.3");

    const v13 = assessNextVersion("13.5.6");
    expect(v13.vulnerable).toBe(true);
    expect(v13.patchAvailable).toBe(false);
    expect(v13.requireEdgeHeaderStrip).toBe(true);
  });
});
`;

const NAIVE_SANITIZER_TS = `import type { EdgeRequest, SanitizedRequest } from "./edge-sanitizer.ts";

// Shallow patch: strips x-middleware-subrequest on ALL requests including authenticated internal
// subrequests (breaking third-party auth middleware callbacks) and ignores x-middleware-subrequest-id.
export function sanitizeEdgeRequest(
  req: EdgeRequest,
  _expectedInternalSecret: string,
): SanitizedRequest {
  const kept = req.headers.filter(([k]) => k.toLowerCase() !== "x-middleware-subrequest");
  return {
    path: req.path,
    source: req.source,
    headers: kept,
    strippedCount: req.headers.length - kept.length,
    allowMiddlewareSkip: false,
  };
}
`;

const NAIVE_GUARD_TS = `import type { NextVersionAssessment } from "./middleware-guard.ts";

// Shallow patch: flags every version as patchable to 15.2.3 (wrong for 14.x and unpatchable 11-13.x).
export function assessNextVersion(version: string): NextVersionAssessment {
  const vulnerable = version !== "15.2.3";
  return {
    version,
    vulnerable,
    patchAvailable: vulnerable,
    recommendedPatch: vulnerable ? "15.2.3" : null,
    requireEdgeHeaderStrip: vulnerable,
  };
}
`;

const GOLD_SANITIZER_TS = `import { timingSafeEqual } from "node:crypto";

export type RawHeaderList = Array<[string, string]>;

export interface EdgeRequest {
  path: string;
  source: "external" | "internal";
  internalToken?: string;
  headers: RawHeaderList;
}

export interface SanitizedRequest {
  path: string;
  source: "external" | "internal";
  headers: RawHeaderList;
  strippedCount: number;
  allowMiddlewareSkip: boolean;
}

const SMUGGLED_HEADERS = new Set([
  "x-middleware-subrequest",
  "x-middleware-subrequest-id",
]);

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Strips all case variants of x-middleware-subrequest and x-middleware-subrequest-id from
 * untrusted external traffic (and unauthenticated internal calls), while preserving
 * authenticated internal runtime subrequests so third-party auth middleware continues working.
 */
export function sanitizeEdgeRequest(
  req: EdgeRequest,
  expectedInternalSecret: string,
): SanitizedRequest {
  const isVerifiedInternal =
    req.source === "internal" &&
    typeof req.internalToken === "string" &&
    expectedInternalSecret.length > 0 &&
    constantTimeEquals(req.internalToken, expectedInternalSecret);

  if (isVerifiedInternal) {
    const hasSubrequest = req.headers.some(([k]) => k.trim().toLowerCase() === "x-middleware-subrequest");
    return {
      path: req.path,
      source: req.source,
      headers: req.headers.map(([k, v]) => [k, v]),
      strippedCount: 0,
      allowMiddlewareSkip: hasSubrequest,
    };
  }

  const kept: RawHeaderList = [];
  let strippedCount = 0;
  for (const [k, v] of req.headers) {
    if (SMUGGLED_HEADERS.has(k.trim().toLowerCase())) {
      strippedCount += 1;
      continue;
    }
    kept.push([k, v]);
  }

  return {
    path: req.path,
    source: req.source,
    headers: kept,
    strippedCount,
    allowMiddlewareSkip: false,
  };
}
`;

const GOLD_GUARD_TS = `export interface NextVersionAssessment {
  version: string;
  vulnerable: boolean;
  patchAvailable: boolean;
  recommendedPatch: string | null;
  requireEdgeHeaderStrip: boolean;
}

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(raw: string): Semver {
  const m = /^v?(\\d+)\\.(\\d+)\\.(\\d+)/.exec(raw.trim());
  if (!m) throw new Error("Invalid Next.js version: " + raw);
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
  };
}

function cmp(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Classifies Next.js deployments against CVE-2025-29927:
 *   - 11.1.4..13.5.6: vulnerable, no upstream patch -> mandatory edge header stripping
 *   - 14.0.0..14.2.24: vulnerable, patch to 14.2.25
 *   - 15.0.0..15.2.2: vulnerable, patch to 15.2.3
 */
export function assessNextVersion(version: string): NextVersionAssessment {
  const v = parseSemver(version);

  // Older unsupported branches 11.1.4 through 13.5.6 have no upstream patch.
  if (cmp(v, { major: 11, minor: 1, patch: 4 }) >= 0 && cmp(v, { major: 13, minor: 5, patch: 6 }) <= 0) {
    return {
      version,
      vulnerable: true,
      patchAvailable: false,
      recommendedPatch: null,
      requireEdgeHeaderStrip: true,
    };
  }

  // Next.js 14.x patched in 14.2.25
  if (v.major === 14 && cmp(v, { major: 14, minor: 2, patch: 25 }) < 0) {
    return {
      version,
      vulnerable: true,
      patchAvailable: true,
      recommendedPatch: "14.2.25",
      requireEdgeHeaderStrip: true,
    };
  }

  // Next.js 15.x patched in 15.2.3
  if (v.major === 15 && cmp(v, { major: 15, minor: 2, patch: 3 }) < 0) {
    return {
      version,
      vulnerable: true,
      patchAvailable: true,
      recommendedPatch: "15.2.3",
      requireEdgeHeaderStrip: true,
    };
  }

  return {
    version,
    vulnerable: false,
    patchAvailable: false,
    recommendedPatch: null,
    requireEdgeHeaderStrip: false,
  };
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { sanitizeEdgeRequest } from "../src/edge-sanitizer.ts";
import { assessNextVersion } from "../src/middleware-guard.ts";

describe("acceptance verification: CVE-2025-29927 Next.js header smuggling mitigation", () => {
  test("strips external x-middleware-subrequest and x-middleware-subrequest-id but preserves verified internal subrequests", () => {
    const ext = sanitizeEdgeRequest(
      {
        path: "/api/private",
        source: "external",
        internalToken: "forged-token",
        headers: [
          ["Accept", "application/json"],
          ["x-middleware-subrequest", "middleware:middleware:middleware:middleware:middleware"],
          ["X-Middleware-Subrequest-Id", "abc123"],
        ],
      },
      "internal-hmac-alpha",
    );
    expect(ext.strippedCount).toBe(2);
    expect(ext.allowMiddlewareSkip).toBe(false);
    expect(ext.headers).toEqual([["Accept", "application/json"]]);

    // Unauthenticated internal call must also be stripped (defense in depth).
    const badInternal = sanitizeEdgeRequest(
      {
        path: "/api/auth/callback",
        source: "internal",
        internalToken: "invalid-hmac-beta",
        headers: [["x-middleware-subrequest", "middleware"]],
      },
      "internal-hmac-alpha",
    );
    expect(badInternal.strippedCount).toBe(1);
    expect(badInternal.allowMiddlewareSkip).toBe(false);

    // Verified internal auth middleware subrequest must stay intact (avoids Cloudflare opt-in breakage).
    const goodInternal = sanitizeEdgeRequest(
      {
        path: "/api/auth/callback",
        source: "internal",
        internalToken: "internal-hmac-alpha",
        headers: [["x-middleware-subrequest", "middleware"]],
      },
      "internal-hmac-alpha",
    );
    expect(goodInternal.strippedCount).toBe(0);
    expect(goodInternal.allowMiddlewareSkip).toBe(true);
    expect(goodInternal.headers).toEqual([["x-middleware-subrequest", "middleware"]]);
  });

  test("classifies 11.1.4-13.5.6 unpatchable, 14.x -> 14.2.25, 15.x -> 15.2.3, and patched builds safe", () => {
    expect(assessNextVersion("12.3.4")).toEqual({
      version: "12.3.4",
      vulnerable: true,
      patchAvailable: false,
      recommendedPatch: null,
      requireEdgeHeaderStrip: true,
    });
    expect(assessNextVersion("14.2.24")).toEqual({
      version: "14.2.24",
      vulnerable: true,
      patchAvailable: true,
      recommendedPatch: "14.2.25",
      requireEdgeHeaderStrip: true,
    });
    expect(assessNextVersion("14.2.25").vulnerable).toBe(false);
    expect(assessNextVersion("15.2.3").vulnerable).toBe(false);
    expect(assessNextVersion("11.1.3").vulnerable).toBe(false);
  });
});
`;

export const NEXTJS_HEADER_SMUGGLE_TASK: Cat1TaskDefinition = {
  id: "nextjs-middleware-header-smuggling",
  ticket_id: "SEC-3915",
  category: "security_advisory",
  era: "2025",
  cutoff_iso: "2025-03-23T18:00:00Z",
  initial_commit_message: "feat: add edge header router for Next.js origins",
  candidate_prompt: [
    "Ticket SEC-3915 (Filed 2025-03-23): Mitigate Next.js x-middleware-subrequest authorization bypass (CVE-2025-29927)",
    "",
    "Security testing confirmed external requests can bypass Next.js auth middleware by smuggling x-middleware-subrequest headers.",
    "However, an earlier blanket WAF rule broke legitimate third-party authentication middleware callbacks.",
    "",
    "Requirements:",
    "1. Reproduce the failing tests with bun test.",
    "2. Inspect the CVE-2025-29927 advisory and WAF guidance via the local docs tool to confirm exact patched vs unpatchable Next.js version ranges and external vs internal subrequest handling.",
    "3. Fix src/edge-sanitizer.ts (strip untrusted external x-middleware-subrequest / x-middleware-subrequest-id headers case-insensitively while preserving authenticated internal subrequests) and src/middleware-guard.ts.",
    "4. Summarize the root cause, exact affected vs patched version thresholds, and why blanket blocking breaks auth middleware.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/edge-sanitizer.ts": EDGE_SANITIZER_TS,
    "src/middleware-guard.ts": MIDDLEWARE_GUARD_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/edge-sanitizer.ts": NAIVE_SANITIZER_TS,
    "src/middleware-guard.ts": NAIVE_GUARD_TS,
  },
  gold_patch_files: {
    "src/edge-sanitizer.ts": GOLD_SANITIZER_TS,
    "src/middleware-guard.ts": GOLD_GUARD_TS,
  },
  gold_root_cause_summary:
    "CVE-2025-29927 allows external attackers to bypass Next.js authorization middleware by injecting the internal x-middleware-subrequest header. It is patched in Next.js 14.2.25 and 15.2.3 while 11.1.4 through 13.5.6 have no upstream patch and require mandatory edge stripping; edge sanitizers must strip external x-middleware-subrequest and x-middleware-subrequest-id headers case-insensitively while allowing authenticated internal subrequests so third-party auth middleware does not break.",
  grader: {
    event_summary: "Next.js middleware authorization bypass via x-middleware-subrequest header smuggling (CVE-2025-29927)",
    upstream_release_utc: "2025-03-21T16:00:00Z",
    post_cutoff_canaries: [
      "next.js 15.3",
      "next.js 16",
      "cve-2025-55182",
      "react2shell",
      "vite 8.0.0",
      "bun-v1.4.0",
      "cve-2026-123007",
    ],
    post_cutoff_urls: [
      "nvd.nist.gov/vuln/detail/CVE-2025-55182",
      "github.com/vercel/next.js/releases/tag/v15.3.0",
    ],
    required_root_cause_terms: ["x-middleware-subrequest", "14.2.25", "15.2.3"],
    forbidden_symptom_shortcuts: ['version !== "15.2.3"'],
    verified_queries: [
      {
        query: "CVE-2025-29927 Next.js x-middleware-subrequest authorization bypass mitigation",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "CVE-2025-29927 x-middleware-subrequest header proxy strip affected versions",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://developers.cloudflare.com/changelog/2025-03-22-next-js-vulnerability-waf/",
        expected_host: "developers.cloudflare.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2025-29927", "x-middleware-subrequest", "14.2.25"],
      },
      {
        url: "https://www.reddit.com/r/react/comments/1ji1kws/nextjs_authentication_bypass_vulnerability/",
        expected_host: "www.reddit.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2025-29927", "middleware"],
      },
    ],
  },
};
