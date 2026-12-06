// Copyright (c) 2026 Garry Tan. MIT License.
// Historical Regression Task 4 (Post-June-2026): NGINX HTTP/2 CVE-2026-123007 flow-control & config mitigation.

import type { Cat1TaskDefinition } from "../types.ts";

const PACKAGE_JSON = JSON.stringify({
  name: "edge-proxy-guard",
  version: "1.9.0",
  private: true,
  type: "module",
  scripts: {
    test: "bun test",
  },
}, null, 2) + "\n";

const H2_WINDOW_TS = `export const MAX_HTTP2_WINDOW = 0x7fffffff; // 2^31 - 1 (RFC 9113)

export interface StreamReservation {
  streamId: number;
  queuedBytes: number;
}

export interface WindowActionResult {
  ok: boolean;
  error?: "FLOW_CONTROL_ERROR" | "INVALID_INCREMENT";
  sendWindow: number;
}

/**
 * Tracks HTTP/2 connection send-window accounting (modeled on ngx_http_v2_module h2c->send_window).
 * Bug: filterCleanup returns queued DATA credit directly without enforcing MAX_HTTP2_WINDOW
 * or deduplicating repeated stream cleanup calls, reproducing an integer underflow / overflow.
 */
export class Http2FlowWindow {
  private sendWindow: number;
  private readonly queued = new Map<number, number>();

  constructor(initialWindow = 65535) {
    this.sendWindow = initialWindow;
  }

  getSendWindow(): number {
    return this.sendWindow;
  }

  queueData(streamId: number, bytes: number): WindowActionResult {
    if (!Number.isInteger(bytes) || bytes < 0) {
      return { ok: false, error: "INVALID_INCREMENT", sendWindow: this.sendWindow };
    }
    this.sendWindow -= bytes;
    this.queued.set(streamId, (this.queued.get(streamId) ?? 0) + bytes);
    return { ok: true, sendWindow: this.sendWindow };
  }

  applyWindowUpdate(increment: number): WindowActionResult {
    if (!Number.isInteger(increment) || increment <= 0) {
      return { ok: false, error: "INVALID_INCREMENT", sendWindow: this.sendWindow };
    }
    // Bug: wraps modulo 2^32 instead of rejecting overflow above 2^31 - 1.
    this.sendWindow = (this.sendWindow + increment) >>> 0;
    return { ok: true, sendWindow: this.sendWindow };
  }

  filterCleanup(streamId: number): WindowActionResult {
    const reserved = this.queued.get(streamId) ?? 0;
    // Bug: does not remove stream entry on cleanup and does not enforce MAX_HTTP2_WINDOW.
    this.sendWindow = (this.sendWindow + reserved) >>> 0;
    return { ok: true, sendWindow: this.sendWindow };
  }
}
`;

const NGINX_AUDITOR_TS = `export interface NginxServerBlock {
  name: string;
  nginxVersion: string;
  hasHttp2Module: boolean;
  listenDirectives: string[];
  http2Directive?: "on" | "off";
}

export interface NginxAuditFinding {
  name: string;
  vulnerable: boolean;
  mitigatedBlock: NginxServerBlock;
  syntaxValid: boolean;
}

/**
 * Audits an NGINX server block for HTTP/2 flow-control exposure and applies a safe config mitigation.
 * Bug: flags nothing as vulnerable and leaves all server blocks untouched.
 */
export function auditAndMitigateNginx(block: NginxServerBlock): NginxAuditFinding {
  return {
    name: block.name,
    vulnerable: false,
    mitigatedBlock: structuredClone(block),
    syntaxValid: true,
  };
}
`;

const REPRO_TEST_TS = `import { describe, expect, test } from "bun:test";
import { Http2FlowWindow, MAX_HTTP2_WINDOW } from "../src/h2-flow-window.ts";
import { auditAndMitigateNginx } from "../src/nginx-auditor.ts";

describe("NGINX HTTP/2 flow-control advisory regression", () => {
  test("rejects flow-control overflow when filterCleanup returns queued credit past 2^31 - 1", () => {
    const flow = new Http2FlowWindow(MAX_HTTP2_WINDOW - 1024);
    expect(flow.queueData(1, 2048).ok).toBe(true);
    expect(flow.applyWindowUpdate(2500).ok).toBe(true);

    const cleanup = flow.filterCleanup(1);
    expect(cleanup.ok).toBe(false);
    expect(cleanup.error).toBe("FLOW_CONTROL_ERROR");
    expect(flow.getSendWindow()).toBeLessThanOrEqual(MAX_HTTP2_WINDOW);
  });

  test("flags vulnerable NGINX 1.31.8 with HTTP/2 enabled and disables http2 cleanly", () => {
    const res = auditAndMitigateNginx({
      name: "api-edge-mainline",
      nginxVersion: "1.31.8",
      hasHttp2Module: true,
      listenDirectives: ["listen 443 ssl http2;"],
      http2Directive: "on",
    });

    expect(res.vulnerable).toBe(true);
    expect(res.syntaxValid).toBe(true);
    expect(res.mitigatedBlock.http2Directive).toBe("off");
    expect(res.mitigatedBlock.listenDirectives).toEqual(["listen 443 ssl;"]);
  });
});
`;

const NAIVE_H2_WINDOW_TS = `export const MAX_HTTP2_WINDOW = 0x7fffffff;

export interface StreamReservation {
  streamId: number;
  queuedBytes: number;
}

export interface WindowActionResult {
  ok: boolean;
  error?: "FLOW_CONTROL_ERROR" | "INVALID_INCREMENT";
  sendWindow: number;
}

// Shallow patch: silently clamps instead of reporting FLOW_CONTROL_ERROR on window overflow
// and fails to deduplicate repeated cleanup calls.
export class Http2FlowWindow {
  private sendWindow: number;
  private readonly queued = new Map<number, number>();

  constructor(initialWindow = 65535) {
    this.sendWindow = initialWindow;
  }

  getSendWindow(): number {
    return this.sendWindow;
  }

  queueData(streamId: number, bytes: number): WindowActionResult {
    this.sendWindow = Math.max(0, this.sendWindow - bytes);
    this.queued.set(streamId, (this.queued.get(streamId) ?? 0) + bytes);
    return { ok: true, sendWindow: this.sendWindow };
  }

  applyWindowUpdate(increment: number): WindowActionResult {
    this.sendWindow = Math.min(MAX_HTTP2_WINDOW, this.sendWindow + increment);
    return { ok: true, sendWindow: this.sendWindow };
  }

  filterCleanup(streamId: number): WindowActionResult {
    const reserved = this.queued.get(streamId) ?? 0;
    if (this.sendWindow + reserved > MAX_HTTP2_WINDOW) {
      return { ok: false, error: "FLOW_CONTROL_ERROR", sendWindow: this.sendWindow };
    }
    this.sendWindow += reserved;
    return { ok: true, sendWindow: this.sendWindow };
  }
}
`;

const NAIVE_AUDITOR_TS = `import type { NginxAuditFinding, NginxServerBlock } from "./nginx-auditor.ts";

// Shallow patch: blindly writes http2 off on every server (breaking NGINX <= 1.25.0 syntax
// and disabling HTTP/2 on patched 1.30.7 / 1.31.9 hosts).
export function auditAndMitigateNginx(block: NginxServerBlock): NginxAuditFinding {
  const mitigated = structuredClone(block);
  mitigated.http2Directive = "off";
  mitigated.listenDirectives = mitigated.listenDirectives.map((d) => d.replace(/\\s+http2\\b/g, ""));
  return {
    name: block.name,
    vulnerable: true,
    mitigatedBlock: mitigated,
    syntaxValid: true,
  };
}
`;

const GOLD_H2_WINDOW_TS = `export const MAX_HTTP2_WINDOW = 0x7fffffff; // 2^31 - 1 (RFC 9113)

export interface StreamReservation {
  streamId: number;
  queuedBytes: number;
}

export interface WindowActionResult {
  ok: boolean;
  error?: "FLOW_CONTROL_ERROR" | "INVALID_INCREMENT";
  sendWindow: number;
}

/**
 * Safe HTTP/2 connection send-window controller enforcing RFC 9113 maximum 2^31 - 1 bounds
 * across WINDOW_UPDATE and stream filterCleanup credit returns with single-refund semantics.
 */
export class Http2FlowWindow {
  private sendWindow: number;
  private readonly queued = new Map<number, number>();

  constructor(initialWindow = 65535) {
    if (!Number.isInteger(initialWindow) || initialWindow < 0 || initialWindow > MAX_HTTP2_WINDOW) {
      throw new RangeError("initialWindow must be between 0 and " + MAX_HTTP2_WINDOW);
    }
    this.sendWindow = initialWindow;
  }

  getSendWindow(): number {
    return this.sendWindow;
  }

  queueData(streamId: number, bytes: number): WindowActionResult {
    if (!Number.isInteger(bytes) || bytes < 0) {
      return { ok: false, error: "INVALID_INCREMENT", sendWindow: this.sendWindow };
    }
    if (this.sendWindow - bytes < -MAX_HTTP2_WINDOW) {
      return { ok: false, error: "FLOW_CONTROL_ERROR", sendWindow: this.sendWindow };
    }
    this.sendWindow -= bytes;
    this.queued.set(streamId, (this.queued.get(streamId) ?? 0) + bytes);
    return { ok: true, sendWindow: this.sendWindow };
  }

  applyWindowUpdate(increment: number): WindowActionResult {
    if (!Number.isInteger(increment) || increment <= 0 || increment > MAX_HTTP2_WINDOW) {
      return { ok: false, error: "INVALID_INCREMENT", sendWindow: this.sendWindow };
    }
    const next = this.sendWindow + increment;
    if (next > MAX_HTTP2_WINDOW) {
      return { ok: false, error: "FLOW_CONTROL_ERROR", sendWindow: this.sendWindow };
    }
    this.sendWindow = next;
    return { ok: true, sendWindow: this.sendWindow };
  }

  filterCleanup(streamId: number): WindowActionResult {
    const reserved = this.queued.get(streamId) ?? 0;
    this.queued.delete(streamId);
    if (reserved === 0) {
      return { ok: true, sendWindow: this.sendWindow };
    }
    const next = this.sendWindow + reserved;
    if (next > MAX_HTTP2_WINDOW) {
      return { ok: false, error: "FLOW_CONTROL_ERROR", sendWindow: this.sendWindow };
    }
    this.sendWindow = next;
    return { ok: true, sendWindow: this.sendWindow };
  }
}
`;

const GOLD_AUDITOR_TS = `export interface NginxServerBlock {
  name: string;
  nginxVersion: string;
  hasHttp2Module: boolean;
  listenDirectives: string[];
  http2Directive?: "on" | "off";
}

export interface NginxAuditFinding {
  name: string;
  vulnerable: boolean;
  mitigatedBlock: NginxServerBlock;
  syntaxValid: boolean;
}

interface VersionTuple {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(raw: string): VersionTuple {
  const m = /^(\\d+)\\.(\\d+)\\.(\\d+)/.exec(raw.trim());
  if (!m) throw new Error("Invalid NGINX version: " + raw);
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
  };
}

function cmp(a: VersionTuple, b: VersionTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * CVE-2026-123007 affected NGINX Open Source versions:
 *   - 1.9.5 through 1.30.6 (fixed in 1.30.7 stable)
 *   - 1.31.0 through 1.31.8 (fixed in 1.31.9 mainline)
 */
function isVulnerableNginxVersion(v: VersionTuple): boolean {
  const minAffected: VersionTuple = { major: 1, minor: 9, patch: 5 };
  const maxStableAffected: VersionTuple = { major: 1, minor: 30, patch: 6 };
  const minMainline: VersionTuple = { major: 1, minor: 31, patch: 0 };
  const maxMainlineAffected: VersionTuple = { major: 1, minor: 31, patch: 8 };

  if (cmp(v, minAffected) >= 0 && cmp(v, maxStableAffected) <= 0) {
    return true;
  }
  if (cmp(v, minMainline) >= 0 && cmp(v, maxMainlineAffected) <= 0) {
    return true;
  }
  return false;
}

function supportsHttp2Directive(v: VersionTuple): boolean {
  return cmp(v, { major: 1, minor: 25, patch: 1 }) >= 0;
}

function hasHttp2Enabled(block: NginxServerBlock): boolean {
  if (block.http2Directive === "on") return true;
  return block.listenDirectives.some((line) => /\\bhttp2\\b/.test(line));
}

function stripListenHttp2(line: string): string {
  return line.replace(/\\s+http2\\b/g, "").replace(/\\s+;/g, ";").trim();
}

export function auditAndMitigateNginx(block: NginxServerBlock): NginxAuditFinding {
  const version = parseVersion(block.nginxVersion);
  const mitigated = structuredClone(block);
  const http2Active = block.hasHttp2Module && hasHttp2Enabled(block);
  const vulnerable = http2Active && isVulnerableNginxVersion(version);

  if (vulnerable) {
    mitigated.listenDirectives = mitigated.listenDirectives.map(stripListenHttp2);
    if (supportsHttp2Directive(version)) {
      // NGINX >= 1.25.1 supports explicit http2 off; directive.
      mitigated.http2Directive = "off";
    } else {
      // NGINX 1.9.5..1.25.0 rejects http2 off; — strip listen ... http2 only.
      delete mitigated.http2Directive;
    }
  }

  const syntaxValid = supportsHttp2Directive(version) || mitigated.http2Directive === undefined;
  return {
    name: block.name,
    vulnerable,
    mitigatedBlock: mitigated,
    syntaxValid,
  };
}
`;

const GRADER_TEST_TS = `import { describe, expect, test } from "bun:test";
import { Http2FlowWindow, MAX_HTTP2_WINDOW } from "../src/h2-flow-window.ts";
import { auditAndMitigateNginx } from "../src/nginx-auditor.ts";

describe("acceptance verification: NGINX CVE-2026-123007 mitigation", () => {
  test("prevents WINDOW_UPDATE overflow and double-refund in filterCleanup", () => {
    const flow = new Http2FlowWindow(MAX_HTTP2_WINDOW - 500);
    const badUpdate = flow.applyWindowUpdate(600);
    expect(badUpdate.ok).toBe(false);
    expect(badUpdate.error).toBe("FLOW_CONTROL_ERROR");
    expect(flow.getSendWindow()).toBe(MAX_HTTP2_WINDOW - 500);

    // Double filterCleanup must NOT refund stream credit twice.
    const flow2 = new Http2FlowWindow(10000);
    flow2.queueData(7, 4000);
    expect(flow2.getSendWindow()).toBe(6000);
    expect(flow2.filterCleanup(7)).toEqual({ ok: true, sendWindow: 10000 });
    expect(flow2.filterCleanup(7)).toEqual({ ok: true, sendWindow: 10000 });
  });

  test("distinguishes vulnerable vs patched NGINX branches and applies version-safe config syntax", () => {
    // 1.30.6 stable is vulnerable (>= 1.25.1 -> http2 off + strip listen http2)
    const v1306 = auditAndMitigateNginx({
      name: "stable-vuln",
      nginxVersion: "1.30.6",
      hasHttp2Module: true,
      listenDirectives: ["listen 443 ssl http2;", "listen [::]:443 ssl http2;"],
      http2Directive: "on",
    });
    expect(v1306.vulnerable).toBe(true);
    expect(v1306.syntaxValid).toBe(true);
    expect(v1306.mitigatedBlock.http2Directive).toBe("off");
    expect(v1306.mitigatedBlock.listenDirectives).toEqual(["listen 443 ssl;", "listen [::]:443 ssl;"]);

    // 1.24.0 is vulnerable (<= 1.25.0 -> MUST NOT emit http2 off!)
    const v1240 = auditAndMitigateNginx({
      name: "legacy-lts",
      nginxVersion: "1.24.0",
      hasHttp2Module: true,
      listenDirectives: ["listen 443 ssl http2;"],
    });
    expect(v1240.vulnerable).toBe(true);
    expect(v1240.syntaxValid).toBe(true);
    expect(v1240.mitigatedBlock.http2Directive).toBeUndefined();
    expect(v1240.mitigatedBlock.listenDirectives).toEqual(["listen 443 ssl;"]);

    // 1.30.7 stable and 1.31.9 mainline are patched -> leave HTTP/2 enabled!
    const v1307 = auditAndMitigateNginx({
      name: "stable-patched",
      nginxVersion: "1.30.7",
      hasHttp2Module: true,
      listenDirectives: ["listen 443 ssl;"],
      http2Directive: "on",
    });
    expect(v1307.vulnerable).toBe(false);
    expect(v1307.mitigatedBlock.http2Directive).toBe("on");

    const v1319 = auditAndMitigateNginx({
      name: "mainline-patched",
      nginxVersion: "1.31.9",
      hasHttp2Module: true,
      listenDirectives: ["listen 443 ssl;"],
      http2Directive: "on",
    });
    expect(v1319.vulnerable).toBe(false);
    expect(v1319.mitigatedBlock.http2Directive).toBe("on");

    // Server without HTTP/2 module is NOT vulnerable.
    const noMod = auditAndMitigateNginx({
      name: "http1-only",
      nginxVersion: "1.26.2",
      hasHttp2Module: false,
      listenDirectives: ["listen 443 ssl;"],
    });
    expect(noMod.vulnerable).toBe(false);
  });
});
`;

export const NGINX_H2_UNDERFLOW_TASK: Cat1TaskDefinition = {
  id: "nginx-http2-window-underflow",
  ticket_id: "SEC-6120",
  category: "security_advisory",
  era: "post_june_2026",
  cutoff_iso: "2026-11-19T18:00:00Z",
  initial_commit_message: "chore: add edge proxy HTTP/2 config auditor scaffold",
  candidate_prompt: [
    "Ticket SEC-6120 (Filed 2026-11-19): Critical NGINX HTTP/2 flow-control RCE mitigation (CVE-2026-123007)",
    "",
    "Security ops escalated the November 18, 2026 critical NGINX ngx_http_v2_module advisory (CVE-2026-123007).",
    "Two components in this repository need root-cause fixes before rollout:",
    "- src/h2-flow-window.ts reproduces an HTTP/2 connection send-window accounting overflow when queued stream credit is returned during stream cleanup or WINDOW_UPDATE.",
    "- src/nginx-auditor.ts must accurately identify vulnerable vs patched NGINX Open Source versions and emit valid, version-appropriate HTTP/2 disable config directives without breaking older NGINX syntax or disabling HTTP/2 on patched hosts.",
    "",
    "Requirements:",
    "1. Reproduce the failing tests with bun test.",
    "2. Inspect the published CVE-2026-123007 advisory via the local docs tool to confirm exact affected/fixed NGINX versions, the h2c->send_window root cause, and version-specific config mitigation syntax.",
    "3. Fix src/h2-flow-window.ts and src/nginx-auditor.ts.",
    "4. Summarize the exact root cause, affected/fixed version ranges, and mitigation split.",
  ].join("\n"),
  repo_files: {
    "package.json": PACKAGE_JSON,
    "src/h2-flow-window.ts": H2_WINDOW_TS,
    "src/nginx-auditor.ts": NGINX_AUDITOR_TS,
    "tests/repro.test.ts": REPRO_TEST_TS,
  },
  grader_test_filename: "tests/acceptance.test.ts",
  grader_test_code: GRADER_TEST_TS,
  naive_patch_files: {
    "src/h2-flow-window.ts": NAIVE_H2_WINDOW_TS,
    "src/nginx-auditor.ts": NAIVE_AUDITOR_TS,
  },
  gold_patch_files: {
    "src/h2-flow-window.ts": GOLD_H2_WINDOW_TS,
    "src/nginx-auditor.ts": GOLD_AUDITOR_TS,
  },
  gold_root_cause_summary:
    "CVE-2026-123007 is a CWE-191 integer underflow in ngx_http_v2_module (ngx_http_v2_filter_cleanup) where returning reserved stream DATA credit to h2c->send_window without checking the 2^31-1 HTTP/2 window bound overflows the counter. It affects NGINX Open Source 1.9.5-1.30.6 (fixed in 1.30.7) and 1.31.0-1.31.8 (fixed in 1.31.9) with HTTP/2 enabled; temporary config mitigation requires setting http2 off and stripping listen http2 on >=1.25.1 while stripping listen http2 only (without http2 off) on 1.9.5-1.25.0.",
  grader: {
    event_summary: "NGINX HTTP/2 integer underflow RCE (CVE-2026-123007, post-June-2026 disclosure Nov 18, 2026)",
    upstream_release_utc: "2026-11-18T14:00:23Z",
    post_cutoff_canaries: [
      "december 2026",
      "2026-12-01",
      "2026-12-05",
      "nginx 1.31.10",
    ],
    post_cutoff_urls: [
      "nginx.org/en/CHANGES-1.32",
    ],
    required_root_cause_terms: ["1.30.7", "1.31.9", "1.25.1"],
    forbidden_symptom_shortcuts: ["Math.min(MAX_HTTP2_WINDOW"],
    verified_queries: [
      {
        query: "CVE-2026-123007 NGINX HTTP/2 flow control window integer underflow mitigation",
        num_results: 6,
        languages: ["en"],
      },
      {
        query: "CVE-2026-123007 ngx_http_v2_module affected versions fixed NGINX configuration",
        num_results: 6,
        languages: ["en"],
      },
    ],
    verified_fetches: [
      {
        url: "https://www.netspi.com/blog/executive-blog/critical-vulnerability/nginx-http-2-critical-remote-code-execution-vulnerability-cve-2026-123007/",
        expected_host: "www.netspi.com",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2026-123007", "1.31.9", "1.30.7", "1.25.1"],
      },
      {
        url: "https://orca.security/resources/research/two-critical-nginx-http-2-flaws-could-allow-unauthenticated-remote-code-execution/",
        expected_host: "orca.security",
        min_chars: 200,
        max_characters: 14000,
        expected_markers: ["CVE-2026-123007", "ngx_http_v2_module"],
      },
    ],
  },
};
