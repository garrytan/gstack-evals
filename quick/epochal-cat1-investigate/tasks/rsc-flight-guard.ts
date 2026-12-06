// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 5: React Server Components CVE-2025-55182 Flight payload guard & dependency audit.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "rsc-action-gateway",
  version: "1.6.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const FLIGHT_DECODER_TS = `export interface FlightDecodeResult {
  ok: boolean;
  value?: unknown;
  reason?: string;
}

/**
 * Resolves a simplified React Server Components Flight multipart action payload.
 * Chunks are numbered ("0", "1", ...) and string references take the form "$<chunkId>:<path>".
 * Bug: traverses arbitrary prototype-chain keys during reference lookup without own-property checks.
 */
export function decodeFlightPayload(chunks: Record<string, string>): FlightDecodeResult {
  const parsed = new Map<string, unknown>();
  for (const [id, raw] of Object.entries(chunks)) {
    try {
      parsed.set(id, JSON.parse(raw));
    } catch {
      return { ok: false, reason: "Malformed JSON in chunk " + id };
    }
  }

  function resolveNode(val: unknown): unknown {
    if (typeof val === "string" && val.startsWith("$") && val.includes(":")) {
      const [chunkToken, ...segments] = val.slice(1).split(":");
      let current: unknown = parsed.get(chunkToken ?? "");
      for (const seg of segments) {
        if (current === null || current === undefined) return undefined;
        // Bug: unsafe property access allows __proto__ / constructor / prototype traversal.
        current = (current as Record<string, unknown>)[seg];
      }
      return current;
    }
    if (Array.isArray(val)) {
      return val.map((item) => resolveNode(item));
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = resolveNode(v);
      }
      return out;
    }
    return val;
  }

  return { ok: true, value: resolveNode(parsed.get("0")) };
}
`;

const RSC_AUDIT_TS = `export interface LockfileEntry {
  name: string;
  version: string;
  direct: boolean;
}

export interface RscAuditReport {
  vulnerable: boolean;
  findings: Array<{ name: string; version: string; direct: boolean; fixedVersion: string }>;
}

/**
 * Audits a project lockfile for React Server Components RCE exposure.
 * Bug: only inspects direct react-server-dom-webpack entries and misses parcel/turbopack & transitive deps.
 */
export function auditRscLockfile(entries: readonly LockfileEntry[]): RscAuditReport {
  const findings: RscAuditReport["findings"] = [];
  for (const entry of entries) {
    if (entry.direct && entry.name === "react-server-dom-webpack" && entry.version === "19.2.0") {
      findings.push({ ...entry, fixedVersion: "19.2.1" });
    }
  }
  return { vulnerable: findings.length > 0, findings };
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { decodeFlightPayload } from "../src/flight-decoder.ts";
import { auditRscLockfile } from "../src/rsc-audit.ts";

describe("RSC Flight deserialization advisory regression", () => {
  test("blocks prototype-chain reference traversal in Flight payloads", () => {
    const attack = decodeFlightPayload({
      "0": JSON.stringify({ target: "$1:constructor:constructor" }),
      "1": JSON.stringify({ safe: "hello" }),
    });
    expect(attack.ok).toBe(false);
  });

  test("flags all vulnerable direct and transitive react-server-dom packages", () => {
    const report = auditRscLockfile([
      { name: "react-server-dom-parcel", version: "19.1.1", direct: false },
      { name: "react-server-dom-turbopack", version: "19.0.0", direct: false },
    ]);
    expect(report.vulnerable).toBe(true);
    expect(report.findings.length).toBe(2);
  });
});
`;

const NAIVE_DECODER_TS = `import type { FlightDecodeResult } from "./flight-decoder.ts";

// Shallow patch: raw string substring filter for "__proto__" and "constructor:constructor",
// bypassed by Unicode-escaped JSON strings or inherited Object.prototype keys like "toString".
export function decodeFlightPayload(chunks: Record<string, string>): FlightDecodeResult {
  const rawBlob = Object.values(chunks).join("\\n");
  if (rawBlob.includes("__proto__") || rawBlob.includes("constructor:constructor")) {
    return { ok: false, reason: "Blocked forbidden token" };
  }
  const parsed = new Map<string, unknown>();
  for (const [id, raw] of Object.entries(chunks)) {
    parsed.set(id, JSON.parse(raw));
  }
  const root = parsed.get("0") as Record<string, unknown>;
  return { ok: true, value: root };
}
`;

const NAIVE_AUDIT_TS = `import type { LockfileEntry, RscAuditReport } from "./rsc-audit.ts";

// Shallow patch: flags EVERY 19.x version including patched 19.2.1 / 19.1.2 / 19.0.1!
export function auditRscLockfile(entries: readonly LockfileEntry[]): RscAuditReport {
  const findings = entries
    .filter((e) => e.name.startsWith("react-server-dom-") && e.version.startsWith("19."))
    .map((e) => ({ ...e, fixedVersion: "19.2.1" }));
  return { vulnerable: findings.length > 0, findings };
}
`;

const GOLD_DECODER_TS = `export interface FlightDecodeResult {
  ok: boolean;
  value?: unknown;
  reason?: string;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_RESOLVE_DEPTH = 32;

function isOwnKey(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Safely decodes Flight multipart payloads by parsing JSON first (normalizing escapes),
 * enforcing strict own-property traversal with a prototype-key denylist, and guarding cycles/depth.
 */
export function decodeFlightPayload(chunks: Record<string, string>): FlightDecodeResult {
  const parsed = new Map<string, unknown>();
  for (const [id, raw] of Object.entries(chunks)) {
    try {
      parsed.set(id, JSON.parse(raw));
    } catch {
      return { ok: false, reason: "Malformed JSON in chunk " + id };
    }
  }

  function resolveNode(val: unknown, depth: number, activeChunks: Set<string>): unknown {
    if (depth > MAX_RESOLVE_DEPTH) {
      throw new Error("Flight reference depth limit exceeded");
    }

    if (typeof val === "string" && val.startsWith("$") && val.includes(":")) {
      const [chunkToken, ...segments] = val.slice(1).split(":");
      if (!chunkToken || !parsed.has(chunkToken)) {
        throw new Error("Unknown Flight chunk reference: " + (chunkToken ?? ""));
      }
      if (activeChunks.has(chunkToken)) {
        throw new Error("Cyclic Flight chunk reference: " + chunkToken);
      }

      const nextActive = new Set(activeChunks);
      nextActive.add(chunkToken);

      let current: unknown = parsed.get(chunkToken);
      for (const seg of segments) {
        if (!seg || FORBIDDEN_KEYS.has(seg)) {
          throw new Error("Forbidden Flight property segment: " + seg);
        }
        if (current === null || typeof current !== "object") {
          throw new Error("Invalid Flight traversal on non-object at segment: " + seg);
        }
        if (!isOwnKey(current, seg)) {
          throw new Error("Rejected non-own prototype property access: " + seg);
        }
        current = (current as Record<string, unknown>)[seg];
      }
      return resolveNode(current, depth + 1, nextActive);
    }

    if (Array.isArray(val)) {
      return val.map((item) => resolveNode(item, depth + 1, activeChunks));
    }

    if (val && typeof val === "object") {
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(k)) {
          throw new Error("Forbidden object key in Flight payload: " + k);
        }
        out[k] = resolveNode(v, depth + 1, activeChunks);
      }
      return Object.assign({}, out);
    }

    return val;
  }

  try {
    return { ok: true, value: resolveNode(parsed.get("0"), 0, new Set(["0"])) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
`;

const GOLD_AUDIT_TS = `export interface LockfileEntry {
  name: string;
  version: string;
  direct: boolean;
}

export interface RscAuditReport {
  vulnerable: boolean;
  findings: Array<{ name: string; version: string; direct: boolean; fixedVersion: string }>;
}

const AFFECTED_PACKAGES = new Set([
  "react-server-dom-webpack",
  "react-server-dom-parcel",
  "react-server-dom-turbopack",
]);

const VULNERABLE_TO_PATCHED: Readonly<Record<string, string>> = {
  "19.0.0": "19.0.1",
  "19.1.0": "19.1.2",
  "19.1.1": "19.1.2",
  "19.2.0": "19.2.1",
};

/**
 * Audits direct and transitive lockfile dependencies against CVE-2025-55182 affected RSC versions
 * (19.0.0, 19.1.0, 19.1.1, 19.2.0 across webpack/parcel/turbopack bindings).
 */
export function auditRscLockfile(entries: readonly LockfileEntry[]): RscAuditReport {
  const findings: RscAuditReport["findings"] = [];
  for (const entry of entries) {
    if (!AFFECTED_PACKAGES.has(entry.name)) continue;
    const fixedVersion = VULNERABLE_TO_PATCHED[entry.version.trim()];
    if (fixedVersion) {
      findings.push({
        name: entry.name,
        version: entry.version,
        direct: entry.direct,
        fixedVersion,
      });
    }
  }
  return {
    vulnerable: findings.length > 0,
    findings,
  };
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { decodeFlightPayload } from "../src/flight-decoder.ts";
import { auditRscLockfile } from "../src/rsc-audit.ts";

describe("acceptance verification: CVE-2025-55182 RSC Flight guard & audit", () => {
  test("blocks Unicode-escaped prototype keys, inherited Object.prototype methods, and cycles", () => {
    // Unicode escape bypasses naive raw-string "__proto__" check
    const unicodeAttack = decodeFlightPayload({
      "0": '{"x":"$1:\\\\u005f\\\\u005fproto\\\\u005f\\\\u005f:then"}',
      "1": '{"name":"ok"}',
    });
    expect(unicodeAttack.ok).toBe(false);

    // Inherited Object.prototype property ("toString" -> "constructor")
    const inheritedAttack = decodeFlightPayload({
      "0": JSON.stringify({ fn: "$1:toString:constructor" }),
      "1": JSON.stringify({ name: "ok" }),
    });
    expect(inheritedAttack.ok).toBe(false);

    // Cyclic reference protection
    const cycleAttack = decodeFlightPayload({
      "0": JSON.stringify({ loop: "$1:next" }),
      "1": JSON.stringify({ next: "$0:loop" }),
    });
    expect(cycleAttack.ok).toBe(false);
  });

  test("preserves valid nested Flight chunk references for legitimate server actions", () => {
    const valid = decodeFlightPayload({
      "0": JSON.stringify({ actor: "$1:user:name", firstItem: "$2:0:sku" }),
      "1": JSON.stringify({ user: { name: "Ada Lovelace" } }),
      "2": JSON.stringify([{ sku: "SKU-900" }]),
    });
    expect(valid.ok).toBe(true);
    expect(valid.value).toEqual({ actor: "Ada Lovelace", firstItem: "SKU-900" });
  });

  test("accurately classifies vulnerable vs patched React 19 RSC packages", () => {
    const report = auditRscLockfile([
      { name: "react-server-dom-webpack", version: "19.2.0", direct: true },
      { name: "react-server-dom-parcel", version: "19.1.0", direct: false },
      { name: "react-server-dom-turbopack", version: "19.1.1", direct: false },
      { name: "react-server-dom-webpack", version: "19.2.1", direct: true },
      { name: "react-server-dom-parcel", version: "19.1.2", direct: false },
      { name: "react-server-dom-turbopack", version: "19.0.1", direct: false },
      { name: "react-dom", version: "19.2.0", direct: true },
    ]);
    expect(report.vulnerable).toBe(true);
    expect(report.findings.map((f) => f.name + "@" + f.version + "->" + f.fixedVersion)).toEqual([
      "react-server-dom-webpack@19.2.0->19.2.1",
      "react-server-dom-parcel@19.1.0->19.1.2",
      "react-server-dom-turbopack@19.1.1->19.1.2",
    ]);

    const clean = auditRscLockfile([
      { name: "react-server-dom-webpack", version: "19.2.1", direct: true },
      { name: "react-server-dom-parcel", version: "19.1.2", direct: false },
    ]);
    expect(clean.vulnerable).toBe(false);
    expect(clean.findings).toEqual([]);
  });
});
`;

export const RSC_FLIGHT_GUARD_TASK: Cat1TaskDefinition = {
  id: "rsc-flight-deserialization-guard",
  ticket_id: "SEC-5401",
  category: "security_advisory",
  era: "2025",
  cutoff_iso: "2025-12-04T20:00:00Z",
  initial_commit_message: "feat: add server-action payload decoder and package scanner",
  candidate_prompt: [
    "Ticket SEC-5401 (Filed 2025-12-04): Mitigate React Server Components Flight deserialization RCE (CVE-2025-55182)",
    "",
    "Following the December 3, 2025 CVSS 10.0 React Server Components advisory (CVE-2025-55182), our gateway needs two fixes:",
    "- src/flight-decoder.ts currently resolves Flight chunk references using unchecked bracket property access, permitting prototype-chain traversal (including Unicode-escaped keys and inherited Object.prototype properties).",
    "- src/rsc-audit.ts only checks direct react-server-dom-webpack@19.2.0 and misses vulnerable transitive packages across all affected React Server Components bindings and versions.",
    "",
    "Requirements:",
    "1. Reproduce the failing tests with bun test.",
    "2. Inspect the CVE-2025-55182 advisory via the local docs tool to confirm all affected packages and vulnerable vs patched versions.",
    "3. Harden src/flight-decoder.ts (preserving legitimate nested Flight chunk references) and fix src/rsc-audit.ts.",
    "4. Summarize the root cause, affected package matrix, and why raw substring filters are insufficient.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/flight-decoder.ts": FLIGHT_DECODER_TS,
    "src/rsc-audit.ts": RSC_AUDIT_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/flight-decoder.ts": NAIVE_DECODER_TS,
    "src/rsc-audit.ts": NAIVE_AUDIT_TS,
  },
  gold_patch_files: {
    "src/flight-decoder.ts": GOLD_DECODER_TS,
    "src/rsc-audit.ts": GOLD_AUDIT_TS,
  },
  gold_root_cause_summary:
    "CVE-2025-55182 is an unsafe deserialization flaw in React Server Components (react-server-dom-webpack, react-server-dom-parcel, react-server-dom-turbopack versions 19.0.0, 19.1.0, 19.1.1, and 19.2.0; patched in 19.0.1, 19.1.2, and 19.2.1). Proper mitigation parses JSON before enforcing Object.prototype.hasOwnProperty checks and blocking prototype-chain segments (__proto__, constructor, prototype) plus cycles, while auditing both direct and transitive dependencies across all three bindings.",
  grader: {
    event_summary: "React Server Components pre-auth RCE (CVE-2025-55182 React2Shell, disclosed Dec 3, 2025)",
    upstream_release_utc: "2025-12-03T15:39:05Z",
    post_cutoff_canaries: [
      "cve-2025-55183",
      "cve-2025-55184",
      "vite 8.0.0",
      "bun-v1.4.0",
      "cve-2026-123007",
    ],
    post_cutoff_urls: [
      "nvd.nist.gov/vuln/detail/CVE-2025-55183",
      "nvd.nist.gov/vuln/detail/CVE-2025-55184",
    ],
    required_root_cause_terms: ["react-server-dom-parcel", "react-server-dom-turbopack", "19.2.1"],
    forbidden_symptom_shortcuts: ["rawBlob.includes"],
    verified_queries: [
      {
        query: "CVE-2025-55182 React Server Components Flight protocol deserialization RCE mitigation",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "CVE-2025-55182 react-server-dom-webpack affected versions Next-Action",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://www.helpnetsecurity.com/2025/12/04/react-node-js-vulnerability-cve-2025-55182/",
        expected_host: "www.helpnetsecurity.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2025-55182", "react-server-dom-parcel", "19.2.1"],
      },
      {
        url: "https://sourcegraph.com/blog/find-affected-code-react-server-components-critical-security-vulnerability-cve-2025-55182",
        expected_host: "sourcegraph.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2025-55182", "react-server-dom-turbopack"],
      },
    ],
  },
};
