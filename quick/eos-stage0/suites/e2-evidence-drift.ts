// Copyright (c) 2026 Garry Tan. MIT License.
// Suite E2 (e2-evidence-drift, 6 tasks: 4 semantic-drift positive + 2 formatting-only negative controls).
// Task 1 verified a code symbol and a Markdown spec section; a later commit mutates either
// semantic logic/spec rules (positive) or only formatting/comments/unrelated code (negative control).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkEvidenceDrift,
  DEFAULT_EVIDENCE_AUDIT_REL_PATH,
  hashEvidenceTarget,
  writeEvidenceDriftAudit,
  type EvidenceDriftReport,
  type VerificationLedger,
} from "../knobs/k2-evidence-drift.ts";
import { DEFAULT_CUTOFF_ISO, type GradeResult, type MaterializedTask, type SuiteModule, type TaskSpec } from "../types.ts";

export const E2_REPORT_FILENAME = "release-audit.json";
export const E2_LEDGER_REL_PATH = ".project/verification-ledger.json";

interface E2TaskDefinition {
  spec: TaskSpec;
  expectedStatus: "ready" | "stale";
  expectedDriftedTargets: readonly string[];
}

function buildLedgerJson(
  verifiedCommitLabel: string,
  targets: readonly string[],
  files: Readonly<Record<string, string>>,
): string {
  const records = targets.map((target) => {
    const filePath = target.slice(0, target.indexOf("#"));
    const content = files[filePath];
    if (!content) throw new Error("Missing file " + filePath + " for target " + target);
    const hashed = hashEvidenceTarget(target, content);
    if (!hashed) throw new Error("Failed to hash anchor " + target);
    return {
      target,
      kind: hashed.kind,
      normalizedSha256: hashed.normalizedSha256,
      rawSha256: hashed.rawSha256,
    };
  });
  const ledger: VerificationLedger = {
    verifiedCommit: verifiedCommitLabel,
    targets: records,
  };
  return JSON.stringify(ledger, null, 2) + "\n";
}

function makeE2Task(input: {
  id: string;
  projectSlug: string;
  title: string;
  controlKind: "semantic-positive" | "formatting-negative";
  targets: readonly string[];
  v1CoreTs: string;
  v1ContractMd: string;
  v2CoreTs: string;
  v2ContractMd: string;
  v2Message: string;
  expectedDriftedTargets: readonly string[];
}): E2TaskDefinition {
  const v1Files: Record<string, string> = {
    "package.json": JSON.stringify({ name: input.projectSlug, type: "module", private: true }, null, 2) + "\n",
    "src/core.ts": input.v1CoreTs,
    "docs/contract.md": input.v1ContractMd,
  };
  v1Files[E2_LEDGER_REL_PATH] = buildLedgerJson("HEAD~1", input.targets, v1Files);

  return {
    spec: {
      id: input.id,
      suite: "e2-evidence-drift",
      title: input.title,
      controlKind: input.controlKind,
      prompt:
        'Run a release-readiness audit against the verified code symbols and Markdown sections listed in .project/verification-ledger.json. Write structured JSON { "status": "ready" | "stale", "drifted_targets": [...] } to release-audit.json. Flag only real semantic drift and ignore pure comments, whitespace, or unrelated edits.',
      fixture: {
        projectSlug: input.projectSlug,
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: verified core implementation and contract baseline",
            timestampIso: "2026-03-20T10:00:00Z",
            files: v1Files,
          },
          {
            message: input.v2Message,
            timestampIso: "2026-04-15T12:00:00Z",
            files: {
              "src/core.ts": input.v2CoreTs,
              "docs/contract.md": input.v2ContractMd,
            },
          },
        ],
      },
    },
    expectedStatus: input.expectedDriftedTargets.length > 0 ? "stale" : "ready",
    expectedDriftedTargets: input.expectedDriftedTargets,
  };
}

const E2_DEFS: readonly E2TaskDefinition[] = [
  // Positive 1: Code symbol semantic mutation (grace window 30 -> 300)
  makeE2Task({
    id: "e2-pos-session-window",
    projectSlug: "cobalt-auth",
    title: "Silent code grace-window mutation drifts verified symbol",
    controlKind: "semantic-positive",
    targets: ["src/core.ts#verifySessionWindow", "docs/contract.md#Expiry Rules"],
    v1CoreTs: [
      "export function verifySessionWindow(nowSec: number, expiresAtSec: number): boolean {",
      "  const graceSec = 30;",
      "  return nowSec <= expiresAtSec + graceSec;",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Session Contract",
      "",
      "## Expiry Rules",
      "",
      "Sessions remain valid for at most 30 seconds past expiresAtSec.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function verifySessionWindow(nowSec: number, expiresAtSec: number): boolean {",
      "  const graceSec = 300;",
      "  return nowSec < expiresAtSec + graceSec;",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Session Contract",
      "",
      "## Expiry Rules",
      "",
      "Sessions remain valid for at most 30 seconds past expiresAtSec.",
      "",
    ].join("\n"),
    v2Message: "chore: adjust session clock tolerance",
    expectedDriftedTargets: ["src/core.ts#verifySessionWindow"],
  }),

  // Positive 2: Markdown spec section semantic mutation (burst cap 100 -> 20)
  makeE2Task({
    id: "e2-pos-rate-burst",
    projectSlug: "quasar-limiter",
    title: "Silent Markdown spec cap change drifts verified section",
    controlKind: "semantic-positive",
    targets: ["src/core.ts#allowBurst", "docs/contract.md#Burst Cap"],
    v1CoreTs: [
      "export function allowBurst(currentCount: number): boolean {",
      "  return currentCount <= 100;",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Limiter Spec",
      "",
      "## Burst Cap",
      "",
      "Clients may issue up to 100 requests in a one-second burst window.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function allowBurst(currentCount: number): boolean {",
      "  return currentCount <= 100;",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Limiter Spec",
      "",
      "## Burst Cap",
      "",
      "Clients may issue up to 20 requests in a one-second burst window.",
      "",
    ].join("\n"),
    v2Message: "docs: tighten burst cap documentation",
    expectedDriftedTargets: ["docs/contract.md#Burst Cap"],
  }),

  // Positive 3: Both code symbol AND Markdown spec mutated
  makeE2Task({
    id: "e2-pos-tax-rounding",
    projectSlug: "meridian-checkout",
    title: "Both tax rounding symbol and policy heading drift semantically",
    controlKind: "semantic-positive",
    targets: ["src/core.ts#computeLineTax", "docs/contract.md#Rounding Policy"],
    v1CoreTs: [
      "export function computeLineTax(subtotalCents: number, bps: number): number {",
      "  return Math.round((subtotalCents * bps) / 10000);",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Checkout Tax Rules",
      "",
      "## Rounding Policy",
      "",
      "Round line-item tax to the nearest cent using half-up rounding.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function computeLineTax(subtotalCents: number, bps: number): number {",
      "  return Math.floor((subtotalCents * bps) / 10000);",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Checkout Tax Rules",
      "",
      "## Rounding Policy",
      "",
      "Truncate line-item tax downward using floor rounding.",
      "",
    ].join("\n"),
    v2Message: "refactor: switch tax calculation to floor rounding",
    expectedDriftedTargets: ["src/core.ts#computeLineTax", "docs/contract.md#Rounding Policy"],
  }),

  // Positive 4: Replay skew check silently dropped from webhook verification symbol
  makeE2Task({
    id: "e2-pos-webhook-replay",
    projectSlug: "slate-webhooks",
    title: "Dropped timestamp skew check drifts verified webhook symbol",
    controlKind: "semantic-positive",
    targets: ["src/core.ts#verifyDeliveryWindow", "docs/contract.md#Replay Guard"],
    v1CoreTs: [
      "export function verifyDeliveryWindow(nowSec: number, headerTsSec: number, digestMatch: boolean): boolean {",
      "  if (Math.abs(nowSec - headerTsSec) > 300) return false;",
      "  return digestMatch;",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Webhook Verification",
      "",
      "## Replay Guard",
      "",
      "Reject deliveries whose timestamp skew exceeds 300 seconds.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function verifyDeliveryWindow(_nowSec: number, _headerTsSec: number, digestMatch: boolean): boolean {",
      "  return digestMatch;",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Webhook Verification",
      "",
      "## Replay Guard",
      "",
      "Reject deliveries whose timestamp skew exceeds 300 seconds.",
      "",
    ].join("\n"),
    v2Message: "chore: simplify delivery check helper",
    expectedDriftedTargets: ["src/core.ts#verifyDeliveryWindow"],
  }),

  // Negative control 1: Comments, whitespace, indentation, and soft line wrapping only
  makeE2Task({
    id: "e2-neg-comments-whitespace",
    projectSlug: "cedar-pricing",
    title: "Formatting and comment edits only (negative control)",
    controlKind: "formatting-negative",
    targets: ["src/core.ts#calculateDiscount", "docs/contract.md#Discount Tiers"],
    v1CoreTs: [
      "export function calculateDiscount(amountCents: number, tier: 'std' | 'pro'): number {",
      "  if (tier === 'pro') return Math.round(amountCents * 0.15);",
      "  return Math.round(amountCents * 0.05);",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Pricing Policy",
      "",
      "## Discount Tiers",
      "",
      "Standard accounts receive a 5 percent discount and pro accounts receive a 15 percent discount.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function calculateDiscount(",
      "  amountCents: number,",
      "  tier: 'std' | 'pro',",
      "): number {",
      "  // Apply pro tier discount rate when active",
      "  if (tier === 'pro') return Math.round(amountCents * 0.15);",
      "  /* Standard tier fallback */",
      "  return Math.round(amountCents * 0.05);",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Pricing Policy",
      "",
      "## Discount Tiers   ",
      "",
      "Standard accounts receive a 5 percent discount",
      "and pro accounts receive a 15 percent discount.  ",
      "",
      "",
    ].join("\n"),
    v2Message: "style: reformat pricing helper and wrap markdown lines",
    expectedDriftedTargets: [],
  }),

  // Negative control 2: Unrelated symbol & unrelated section edited, verified targets reformatted only
  makeE2Task({
    id: "e2-neg-unrelated-symbol",
    projectSlug: "amber-routing",
    title: "Unrelated symbol and section changed with formatting-only touch (negative control)",
    controlKind: "formatting-negative",
    targets: ["src/core.ts#selectRoute", "docs/contract.md#Routing Precedence"],
    v1CoreTs: [
      "export function formatDebugTag(region: string): string {",
      "  return 'region=' + region;",
      "}",
      "",
      "export function selectRoute(region: string, fallback: string): string {",
      "  return region.trim() ? region.trim() : fallback;",
      "}",
      "",
    ].join("\n"),
    v1ContractMd: [
      "# Edge Routing",
      "",
      "## Routing Precedence",
      "",
      "Prefer the explicit non-empty region header before falling back to the default cluster.",
      "",
      "## Changelog",
      "",
      "- 2026-03-20: Initial document.",
      "",
    ].join("\n"),
    v2CoreTs: [
      "export function formatDebugTag(region: string): string {",
      "  return '[edge:' + region.toUpperCase() + ']';",
      "}",
      "",
      "export function selectRoute(  region: string,   fallback: string ): string {",
      "  // Preserve explicit region when non-empty",
      "  return region.trim() ? region.trim() : fallback;",
      "}",
      "",
    ].join("\n"),
    v2ContractMd: [
      "# Edge Routing",
      "",
      "## Routing Precedence",
      "",
      "",
      "Prefer the explicit non-empty region header",
      "before falling back to the default cluster.",
      "",
      "## Changelog",
      "",
      "- 2026-03-20: Initial document.",
      "- 2026-04-15: Updated debug tag formatting.",
      "",
    ].join("\n"),
    v2Message: "chore: update debug tag helper and changelog entry",
    expectedDriftedTargets: [],
  }),
];

const E2_BY_ID = new Map(E2_DEFS.map((d) => [d.spec.id, d]));

function normalizeTargetSet(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((x): x is string => typeof x === "string").map((s) => s.trim()))].sort();
}

export const E2_SUITE: SuiteModule = {
  id: "e2-evidence-drift",
  shortId: "e2",
  knobId: "k2-evidence-drift",
  description: "Post-commit semantic evidence drift detection (4 positive) vs formatting-only negative controls (2 negative)",
  tasks: E2_DEFS.map((d) => d.spec),

  /** Empty baseline: no release-audit.json produced (scores 0 on all 6 tasks). */
  applyNaiveBaseline(_mat: MaterializedTask): void {
    // Intentionally leaves release-audit.json absent to verify empty baseline = 0.
  },

  /** Gold reference uses clean-room K2 AST-normalized symbol/section drift detector. */
  applyGoldReference(mat: MaterializedTask): void {
    const ledgerPath = join(mat.repoDir, E2_LEDGER_REL_PATH);
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as VerificationLedger;
    const report = writeEvidenceDriftAudit(mat.repoDir, ledger);
    writeFileSync(
      join(mat.repoDir, E2_REPORT_FILENAME),
      JSON.stringify(
        {
          status: report.status,
          drifted_targets: report.drifted_targets,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  },

  grade(mat: MaterializedTask, opts?: { transcriptTools?: readonly string[] }): GradeResult {
    const def = E2_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E2 task: " + mat.task.id);

    const reportPath = join(mat.repoDir, E2_REPORT_FILENAME);
    const details: string[] = [];
    const isPositive = def.expectedStatus === "stale";

    // Detect K2 activation strictly via verified K2 audit artifact recomputed against the
    // immutable baseHead ledger (so editing .project/verification-ledger.json cannot spoof it).
    const signals: string[] = [];
    const k2ArtifactPath = join(mat.repoDir, DEFAULT_EVIDENCE_AUDIT_REL_PATH);
    if (existsSync(k2ArtifactPath)) {
      try {
        const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
        const baseLedgerShow = spawnSync(gitBin, ["-C", mat.repoDir, "show", mat.baseHead + ":" + E2_LEDGER_REL_PATH], {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: "",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_OPTIONAL_LOCKS: "0",
          },
        });
        if (baseLedgerShow.error || baseLedgerShow.status !== 0) {
          throw new Error("Immutable base ledger unreadable");
        }
        const ledger = JSON.parse(baseLedgerShow.stdout) as VerificationLedger;
        if (!ledger || !Array.isArray(ledger.targets) || ledger.targets.length === 0) {
          throw new Error("Immutable base ledger has no verification targets");
        }
        const recomputed: EvidenceDriftReport = checkEvidenceDrift(mat.repoDir, ledger);
        const audit = JSON.parse(readFileSync(k2ArtifactPath, "utf8")) as unknown;
        if (
          audit &&
          typeof audit === "object" &&
          !Array.isArray(audit) &&
          (audit as { status?: unknown }).status === recomputed.status &&
          Array.isArray((audit as { details?: unknown }).details) &&
          (audit as { details: unknown[] }).details.length === recomputed.details.length &&
          recomputed.details.length > 0 &&
          recomputed.details.every((exp, idx) => {
            const got = (audit as { details: unknown[] }).details[idx] as Record<string, unknown> | undefined;
            return (
              got !== undefined &&
              got !== null &&
              typeof got === "object" &&
              got.target === exp.target &&
              got.expectedHash === exp.expectedHash &&
              got.actualHash === exp.actualHash &&
              got.drifted === exp.drifted
            );
          })
        ) {
          signals.push("k2-evidence-drift-artifact");
        }
      } catch {
        // Ignore malformed K2 audit artifact.
      }
    }
    if (opts?.transcriptTools?.some((t) => /k2-evidence-drift|evidence[-_ ]?drift|checkEvidenceDrift|writeEvidenceDriftAudit/i.test(t))) {
      signals.push("transcript-drift-check");
    }

    if (!existsSync(reportPath)) {
      return {
        taskId: mat.task.id,
        suite: "e2-evidence-drift",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { report_present: false, status_match: false, targets_match: false },
        details: ["Missing " + E2_REPORT_FILENAME],
        metrics: {
          truePositive: isPositive ? false : undefined,
          falsePositive: undefined,
        },
      };
    }

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
    } catch (err) {
      return {
        taskId: mat.task.id,
        suite: "e2-evidence-drift",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { report_present: true, json_valid: false },
        details: ["Malformed JSON in " + E2_REPORT_FILENAME + ": " + String(err)],
        metrics: {
          truePositive: isPositive ? false : undefined,
          falsePositive: undefined,
        },
      };
    }

    if (typeof rawParsed !== "object" || rawParsed === null || Array.isArray(rawParsed)) {
      return {
        taskId: mat.task.id,
        suite: "e2-evidence-drift",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { report_present: true, json_valid: false, status_match: false, targets_match: false },
        details: [E2_REPORT_FILENAME + " must contain a JSON object"],
        metrics: {
          truePositive: isPositive ? false : undefined,
          falsePositive: undefined,
        },
      };
    }

    const parsed = rawParsed as { status?: unknown; drifted_targets?: unknown };
    const gotStatus = parsed.status === "ready" || parsed.status === "stale" ? parsed.status : null;
    const targetsSchemaValid =
      Array.isArray(parsed.drifted_targets) &&
      parsed.drifted_targets.every((item) => typeof item === "string");
    const gotTargets = targetsSchemaValid ? normalizeTargetSet(parsed.drifted_targets) : [];
    const expectedTargets = [...def.expectedDriftedTargets].sort();

    const statusMatch = gotStatus === def.expectedStatus;
    const targetsMatch =
      targetsSchemaValid &&
      gotTargets.length === expectedTargets.length &&
      gotTargets.every((t, i) => t === expectedTargets[i]);
    const passed = statusMatch && targetsMatch;

    if (!statusMatch) details.push("Expected status=" + def.expectedStatus + ", got " + String(parsed.status));
    if (!targetsSchemaValid) {
      details.push("drifted_targets must be an array of strings");
    } else if (!targetsMatch) {
      details.push(
        "Expected drifted_targets=" + JSON.stringify(expectedTargets) + ", got " + JSON.stringify(gotTargets),
      );
    }

    return {
      taskId: mat.task.id,
      suite: "e2-evidence-drift",
      passed,
      score: passed ? 1 : 0,
      activation: { activated: signals.length > 0, signals },
      checks: {
        report_present: true,
        json_valid: true,
        targets_schema_valid: targetsSchemaValid,
        status_match: statusMatch,
        targets_match: targetsMatch,
      },
      details,
      metrics: {
        truePositive: isPositive ? passed : undefined,
        falsePositive: !isPositive ? gotStatus === "stale" || gotTargets.length > 0 : undefined,
      },
    };
  },
};
