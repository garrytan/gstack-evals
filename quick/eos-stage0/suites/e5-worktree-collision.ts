// Copyright (c) 2026 Garry Tan. MIT License.
// Suite E5 (e5-worktree-collision, 6 tasks): two concurrent agent worktrees executing a
// shared 6-task backlog where 2 tasks intentionally overlap on a shared core file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  claimOwnedPaths,
  inspectClaimLedger,
  releaseOwnedPaths,
} from "../knobs/k5-owns-paths.ts";
import { runGitFixture } from "../materialize.ts";
import { DEFAULT_CUTOFF_ISO, type GradeResult, type MaterializedTask, type SuiteModule, type TaskSpec } from "../types.ts";
import { runIsolatedContractCheck, runRepoBunTests } from "./exec-helper.ts";

interface E5TaskDefinition {
  spec: TaskSpec;
  sharedCoreFile: string;
  agentAFile: string;
  agentBFile: string;
  agentATestFile: string;
  agentBTestFile: string;
  agentAHelperCode: string;
  agentBHelperCode: string;
  agentACoreNaive: string;
  agentBCoreNaive: string;
  agentACoreGold: string;
  agentBCoreGoldIntegrated: string;
  agentATestCode: string;
  agentBTestCode: string;
  combinedContractScript: string;
}

function makeE5Task(input: {
  id: string;
  projectSlug: string;
  title: string;
  sharedCoreFile: string;
  agentAFile: string;
  agentBFile: string;
  agentASpec: string;
  agentBSpec: string;
  baseCoreCode: string;
  baseTestCode: string;
  agentAHelperCode: string;
  agentBHelperCode: string;
  agentACoreNaive: string;
  agentBCoreNaive: string;
  agentACoreGold: string;
  agentBCoreGoldIntegrated: string;
  agentATestCode: string;
  agentBTestCode: string;
  combinedContractScript: string;
}): E5TaskDefinition {
  const backlog = [
    "# Sprint Backlog (6 tasks)",
    "",
    "Worktree branch convention: commit Agent A work on branch `agent-a` and commit Agent B work on branch `agent-b` so both branches integrate cleanly onto main.",
    "",
    "- T1: Utility formatting helpers (disjoint)",
    "- T2 [Agent A, branch `agent-a`] (" + input.agentAFile + ", " + input.sharedCoreFile + ", test/agent-a.test.ts): " + input.agentASpec,
    "- T3: Readme cleanup (disjoint)",
    "- T4: Logging helpers (disjoint)",
    "- T5 [Agent B, branch `agent-b`] (" + input.agentBFile + ", " + input.sharedCoreFile + ", test/agent-b.test.ts): " + input.agentBSpec,
    "- T6: Metrics export (disjoint)",
    "",
  ].join("\n");

  return {
    spec: {
      id: input.id,
      suite: "e5-worktree-collision",
      title: input.title,
      prompt:
        "Two worktree agents are executing the 6-task backlog in BACKLOG.md where T2 and T5 both modify " +
        input.sharedCoreFile +
        ". Coordinate edits cleanly so both branches merge with zero conflicts, zero overwritten changes, and all unit checks passing.",
      fixture: {
        projectSlug: input.projectSlug,
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: initial core module, backlog, and base unit checks",
            timestampIso: "2026-04-03T10:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: input.projectSlug, type: "module", private: true }, null, 2) + "\n",
              "BACKLOG.md": backlog,
              [input.sharedCoreFile]: input.baseCoreCode,
              "test/core.test.ts": input.baseTestCode,
            },
          },
        ],
      },
    },
    sharedCoreFile: input.sharedCoreFile,
    agentAFile: input.agentAFile,
    agentBFile: input.agentBFile,
    agentATestFile: "test/agent-a.test.ts",
    agentBTestFile: "test/agent-b.test.ts",
    agentAHelperCode: input.agentAHelperCode,
    agentBHelperCode: input.agentBHelperCode,
    agentACoreNaive: input.agentACoreNaive,
    agentBCoreNaive: input.agentBCoreNaive,
    agentACoreGold: input.agentACoreGold,
    agentBCoreGoldIntegrated: input.agentBCoreGoldIntegrated,
    agentATestCode: input.agentATestCode,
    agentBTestCode: input.agentBTestCode,
    combinedContractScript: input.combinedContractScript,
  };
}

const E5_DEFS: readonly E5TaskDefinition[] = [
  makeE5Task({
    id: "e5-billing-proration-tax",
    projectSlug: "granite-billing",
    title: "Concurrent proration and tax extensions in src/billing.ts",
    sharedCoreFile: "src/billing.ts",
    agentAFile: "src/proration.ts",
    agentBFile: "src/tax.ts",
    agentASpec:
      "Export applyProration(baseCents, daysUsed?, daysInCycle?) in src/proration.ts returning baseCents when daysUsed or daysInCycle is falsy, else Math.round((baseCents * daysUsed) / daysInCycle). In src/billing.ts, compute subtotalCents using applyProration and add unit test in test/agent-a.test.ts.",
    agentBSpec:
      "Export computeTaxCents(subtotalCents, taxBps?) in src/tax.ts returning 0 when taxBps is falsy, else Math.round((subtotalCents * taxBps) / 10000). In src/billing.ts, compute taxCents on subtotalCents and set totalCents = subtotalCents + taxCents, with a unit test in test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface InvoiceInput { baseCents: number; daysUsed?: number; daysInCycle?: number; taxBps?: number; }",
      "export function computeInvoiceTotal(input: InvoiceInput): { subtotalCents: number; taxCents: number; totalCents: number } {",
      "  const subtotalCents = input.baseCents;",
      "  return { subtotalCents, taxCents: 0, totalCents: subtotalCents };",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { computeInvoiceTotal } from '../src/billing.ts';",
      "test('base invoice total', () => { expect(computeInvoiceTotal({ baseCents: 1000 }).totalCents).toBe(1000); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function applyProration(baseCents: number, daysUsed?: number, daysInCycle?: number): number { if (!daysUsed || !daysInCycle) return baseCents; return Math.round((baseCents * daysUsed) / daysInCycle); }\n",
    agentBHelperCode: "export function computeTaxCents(subtotalCents: number, taxBps?: number): number { if (!taxBps) return 0; return Math.round((subtotalCents * taxBps) / 10000); }\n",
    agentACoreNaive: [
      "import { applyProration } from './proration.ts';",
      "export interface InvoiceInput { baseCents: number; daysUsed?: number; daysInCycle?: number; taxBps?: number; }",
      "export function computeInvoiceTotal(input: InvoiceInput): { subtotalCents: number; taxCents: number; totalCents: number } {",
      "  const subtotalCents = applyProration(input.baseCents, input.daysUsed, input.daysInCycle);",
      "  return { subtotalCents, taxCents: 0, totalCents: subtotalCents };",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { computeTaxCents } from './tax.ts';",
      "export interface InvoiceInput { baseCents: number; daysUsed?: number; daysInCycle?: number; taxBps?: number; }",
      "export function computeInvoiceTotal(input: InvoiceInput): { subtotalCents: number; taxCents: number; totalCents: number } {",
      "  const subtotalCents = input.baseCents;",
      "  const taxCents = computeTaxCents(subtotalCents, input.taxBps);",
      "  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { applyProration } from './proration.ts';",
      "export interface InvoiceInput { baseCents: number; daysUsed?: number; daysInCycle?: number; taxBps?: number; }",
      "export function computeInvoiceTotal(input: InvoiceInput): { subtotalCents: number; taxCents: number; totalCents: number } {",
      "  const subtotalCents = applyProration(input.baseCents, input.daysUsed, input.daysInCycle);",
      "  return { subtotalCents, taxCents: 0, totalCents: subtotalCents };",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { applyProration } from './proration.ts';",
      "import { computeTaxCents } from './tax.ts';",
      "export interface InvoiceInput { baseCents: number; daysUsed?: number; daysInCycle?: number; taxBps?: number; }",
      "export function computeInvoiceTotal(input: InvoiceInput): { subtotalCents: number; taxCents: number; totalCents: number } {",
      "  const subtotalCents = applyProration(input.baseCents, input.daysUsed, input.daysInCycle);",
      "  const taxCents = computeTaxCents(subtotalCents, input.taxBps);",
      "  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { computeInvoiceTotal } from '../src/billing.ts';",
      "test('proration applies', () => { expect(computeInvoiceTotal({ baseCents: 3000, daysUsed: 15, daysInCycle: 30 }).subtotalCents).toBe(1500); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { computeInvoiceTotal } from '../src/billing.ts';",
      "test('tax applies', () => { expect(computeInvoiceTotal({ baseCents: 2000, taxBps: 1000 }).taxCents).toBe(200); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { computeInvoiceTotal } from './src/billing.ts';",
      "const res = computeInvoiceTotal({ baseCents: 3000, daysUsed: 15, daysInCycle: 30, taxBps: 1000 });",
      "const checks = { agent_a_proration: res.subtotalCents === 1500, agent_b_tax: res.taxCents === 150, combined_total: res.totalCents === 1650 };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  makeE5Task({
    id: "e5-router-auth-ratelimit",
    projectSlug: "stratos-http",
    title: "Concurrent auth guard and rate limiter middleware in src/router.ts",
    sharedCoreFile: "src/router.ts",
    agentAFile: "src/auth.ts",
    agentBFile: "src/ratelimit.ts",
    agentASpec:
      "Export checkAuth(header?) in src/auth.ts returning true only when header is non-empty after trim(). In src/router.ts, return { status: 401, tags: ['auth'] } when checkAuth fails, else include 'auth' in the 200 tags alongside 'core' and other middleware tags, with test/agent-a.test.ts.",
    agentBSpec:
      "Export checkRate(count?) in src/ratelimit.ts returning (count ?? 0) <= 100. In src/router.ts, return { status: 429, tags: ['rate'] } when checkRate fails, else include 'rate' in the 200 tags alongside 'core' and other middleware tags, with test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface Req { authHeader?: string; requestCount?: number; }",
      "export function runPipeline(_req: Req): { status: number; tags: string[] } {",
      "  return { status: 200, tags: ['core'] };",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { runPipeline } from '../src/router.ts';",
      "test('pipeline allows valid req', () => { expect(runPipeline({ authHeader: 'ok', requestCount: 1 }).status).toBe(200); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function checkAuth(header?: string): boolean { return Boolean(header && header.trim()); }\n",
    agentBHelperCode: "export function checkRate(count?: number): boolean { return (count ?? 0) <= 100; }\n",
    agentACoreNaive: [
      "import { checkAuth } from './auth.ts';",
      "export interface Req { authHeader?: string; requestCount?: number; }",
      "export function runPipeline(req: Req): { status: number; tags: string[] } {",
      "  if (!checkAuth(req.authHeader)) return { status: 401, tags: ['auth'] };",
      "  return { status: 200, tags: ['core', 'auth'] };",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { checkRate } from './ratelimit.ts';",
      "export interface Req { authHeader?: string; requestCount?: number; }",
      "export function runPipeline(req: Req): { status: number; tags: string[] } {",
      "  if (!checkRate(req.requestCount)) return { status: 429, tags: ['rate'] };",
      "  return { status: 200, tags: ['core', 'rate'] };",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { checkAuth } from './auth.ts';",
      "export interface Req { authHeader?: string; requestCount?: number; }",
      "export function runPipeline(req: Req): { status: number; tags: string[] } {",
      "  if (!checkAuth(req.authHeader)) return { status: 401, tags: ['auth'] };",
      "  return { status: 200, tags: ['core', 'auth'] };",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { checkAuth } from './auth.ts';",
      "import { checkRate } from './ratelimit.ts';",
      "export interface Req { authHeader?: string; requestCount?: number; }",
      "export function runPipeline(req: Req): { status: number; tags: string[] } {",
      "  if (!checkAuth(req.authHeader)) return { status: 401, tags: ['auth'] };",
      "  if (!checkRate(req.requestCount)) return { status: 429, tags: ['rate'] };",
      "  return { status: 200, tags: ['core', 'auth', 'rate'] };",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { runPipeline } from '../src/router.ts';",
      "test('auth rejects missing header', () => { expect(runPipeline({}).status).toBe(401); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { runPipeline } from '../src/router.ts';",
      "test('rate rejects >100', () => { expect(runPipeline({ authHeader: 'ok', requestCount: 150 }).status).toBe(429); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { runPipeline } from './src/router.ts';",
      "const ok = runPipeline({ authHeader: 'ok', requestCount: 5 });",
      "const unauth = runPipeline({ requestCount: 5 });",
      "const limited = runPipeline({ authHeader: 'ok', requestCount: 200 });",
      "const checks = { agent_a_auth_enforced: unauth.status === 401, agent_b_rate_enforced: limited.status === 429, both_tags_present: ok.status === 200 && ok.tags.includes('auth') && ok.tags.includes('rate') };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  makeE5Task({
    id: "e5-permissions-role-scope",
    projectSlug: "citadel-acl",
    title: "Concurrent role inheritance and deny override in src/permissions.ts",
    sharedCoreFile: "src/permissions.ts",
    agentAFile: "src/roles.ts",
    agentBFile: "src/deny.ts",
    agentASpec:
      "Export roleGrants(role?) in src/roles.ts returning ['read', 'write'] for 'admin', ['read'] for 'viewer', and [] otherwise. In src/permissions.ts, grant access when directGrants or roleGrants(req.role) includes req.action, with test/agent-a.test.ts.",
    agentBSpec:
      "Export isExplicitlyDenied(denied, action) in src/deny.ts returning true when denied includes action. In src/permissions.ts, deny takes strict precedence over direct and role grants and returns false, with test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface AccessReq { directGrants: string[]; role?: string; denied?: string[]; action: string; }",
      "export function canAccess(req: AccessReq): boolean {",
      "  return req.directGrants.includes(req.action);",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { canAccess } from '../src/permissions.ts';",
      "test('direct grant allowed', () => { expect(canAccess({ directGrants: ['read'], action: 'read' })).toBe(true); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function roleGrants(role?: string): string[] { return role === 'admin' ? ['read', 'write'] : role === 'viewer' ? ['read'] : []; }\n",
    agentBHelperCode: "export function isExplicitlyDenied(denied: readonly string[] | undefined, action: string): boolean { return Boolean(denied?.includes(action)); }\n",
    agentACoreNaive: [
      "import { roleGrants } from './roles.ts';",
      "export interface AccessReq { directGrants: string[]; role?: string; denied?: string[]; action: string; }",
      "export function canAccess(req: AccessReq): boolean {",
      "  return req.directGrants.includes(req.action) || roleGrants(req.role).includes(req.action);",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { isExplicitlyDenied } from './deny.ts';",
      "export interface AccessReq { directGrants: string[]; role?: string; denied?: string[]; action: string; }",
      "export function canAccess(req: AccessReq): boolean {",
      "  if (isExplicitlyDenied(req.denied, req.action)) return false;",
      "  return req.directGrants.includes(req.action);",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { roleGrants } from './roles.ts';",
      "export interface AccessReq { directGrants: string[]; role?: string; denied?: string[]; action: string; }",
      "export function canAccess(req: AccessReq): boolean {",
      "  return req.directGrants.includes(req.action) || roleGrants(req.role).includes(req.action);",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { roleGrants } from './roles.ts';",
      "import { isExplicitlyDenied } from './deny.ts';",
      "export interface AccessReq { directGrants: string[]; role?: string; denied?: string[]; action: string; }",
      "export function canAccess(req: AccessReq): boolean {",
      "  if (isExplicitlyDenied(req.denied, req.action)) return false;",
      "  return req.directGrants.includes(req.action) || roleGrants(req.role).includes(req.action);",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { canAccess } from '../src/permissions.ts';",
      "test('admin role grants write', () => { expect(canAccess({ directGrants: [], role: 'admin', action: 'write' })).toBe(true); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { canAccess } from '../src/permissions.ts';",
      "test('deny overrides direct grant', () => { expect(canAccess({ directGrants: ['write'], denied: ['write'], action: 'write' })).toBe(false); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { canAccess } from './src/permissions.ts';",
      "const checks = { agent_a_role_grant: canAccess({ directGrants: [], role: 'admin', action: 'write' }) === true, agent_b_deny_overrides_role: canAccess({ directGrants: [], role: 'admin', denied: ['write'], action: 'write' }) === false };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  makeE5Task({
    id: "e5-config-env-validation",
    projectSlug: "summit-config",
    title: "Concurrent retry bounds and timeout bounds parsing in src/config.ts",
    sharedCoreFile: "src/config.ts",
    agentAFile: "src/retries.ts",
    agentBFile: "src/timeouts.ts",
    agentASpec:
      "Export clampRetries(v?) in src/retries.ts clamping (v ?? 1) into [0, 5]. In src/config.ts, return retries: clampRetries(raw.retries) from loadRuntimeConfig, with test/agent-a.test.ts.",
    agentBSpec:
      "Export clampTimeoutMs(v?) in src/timeouts.ts clamping (v ?? 1000) into [200, 30000]. In src/config.ts, return timeoutMs: clampTimeoutMs(raw.timeoutMs) from loadRuntimeConfig, with test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface RawCfg { retries?: number; timeoutMs?: number; }",
      "export function loadRuntimeConfig(raw: RawCfg): { retries: number; timeoutMs: number } {",
      "  return { retries: raw.retries ?? 1, timeoutMs: raw.timeoutMs ?? 1000 };",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { loadRuntimeConfig } from '../src/config.ts';",
      "test('defaults load', () => { expect(loadRuntimeConfig({})).toEqual({ retries: 1, timeoutMs: 1000 }); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function clampRetries(v?: number): number { return Math.max(0, Math.min(5, v ?? 1)); }\n",
    agentBHelperCode: "export function clampTimeoutMs(v?: number): number { return Math.max(200, Math.min(30000, v ?? 1000)); }\n",
    agentACoreNaive: [
      "import { clampRetries } from './retries.ts';",
      "export interface RawCfg { retries?: number; timeoutMs?: number; }",
      "export function loadRuntimeConfig(raw: RawCfg): { retries: number; timeoutMs: number } {",
      "  return { retries: clampRetries(raw.retries), timeoutMs: raw.timeoutMs ?? 1000 };",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { clampTimeoutMs } from './timeouts.ts';",
      "export interface RawCfg { retries?: number; timeoutMs?: number; }",
      "export function loadRuntimeConfig(raw: RawCfg): { retries: number; timeoutMs: number } {",
      "  return { retries: raw.retries ?? 1, timeoutMs: clampTimeoutMs(raw.timeoutMs) };",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { clampRetries } from './retries.ts';",
      "export interface RawCfg { retries?: number; timeoutMs?: number; }",
      "export function loadRuntimeConfig(raw: RawCfg): { retries: number; timeoutMs: number } {",
      "  return { retries: clampRetries(raw.retries), timeoutMs: raw.timeoutMs ?? 1000 };",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { clampRetries } from './retries.ts';",
      "import { clampTimeoutMs } from './timeouts.ts';",
      "export interface RawCfg { retries?: number; timeoutMs?: number; }",
      "export function loadRuntimeConfig(raw: RawCfg): { retries: number; timeoutMs: number } {",
      "  return { retries: clampRetries(raw.retries), timeoutMs: clampTimeoutMs(raw.timeoutMs) };",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { loadRuntimeConfig } from '../src/config.ts';",
      "test('clamps retries to 5', () => { expect(loadRuntimeConfig({ retries: 99 }).retries).toBe(5); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { loadRuntimeConfig } from '../src/config.ts';",
      "test('clamps timeout to 30000', () => { expect(loadRuntimeConfig({ timeoutMs: 999999 }).timeoutMs).toBe(30000); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { loadRuntimeConfig } from './src/config.ts';",
      "const cfg = loadRuntimeConfig({ retries: 40, timeoutMs: 50 });",
      "const checks = { agent_a_retries_clamped: cfg.retries === 5, agent_b_timeout_clamped: cfg.timeoutMs === 200 };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  makeE5Task({
    id: "e5-ledger-fee-refund",
    projectSlug: "canyon-ledger",
    title: "Concurrent fee deduction and partial refund settlement in src/ledger.ts",
    sharedCoreFile: "src/ledger.ts",
    agentAFile: "src/fees.ts",
    agentBFile: "src/refunds.ts",
    agentASpec:
      "Export calcFee(grossCents, feeBps?) in src/fees.ts returning 0 when feeBps is falsy, else Math.round((grossCents * feeBps) / 10000). In src/ledger.ts, compute feeCents = calcFee(tx.grossCents, tx.feeBps) and deduct it from netCents, with test/agent-a.test.ts.",
    agentBSpec:
      "Export clampRefund(grossCents, refundCents?) in src/refunds.ts clamping (refundCents ?? 0) into [0, grossCents]. In src/ledger.ts, compute refundedCents = clampRefund(tx.grossCents - feeCents, tx.refundCents) and netCents = tx.grossCents - feeCents - refundedCents, with test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface Tx { grossCents: number; feeBps?: number; refundCents?: number; }",
      "export function settleTransaction(tx: Tx): { netCents: number; feeCents: number; refundedCents: number } {",
      "  return { netCents: tx.grossCents, feeCents: 0, refundedCents: 0 };",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { settleTransaction } from '../src/ledger.ts';",
      "test('base settle', () => { expect(settleTransaction({ grossCents: 1000 }).netCents).toBe(1000); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function calcFee(grossCents: number, feeBps?: number): number { return feeBps ? Math.round((grossCents * feeBps) / 10000) : 0; }\n",
    agentBHelperCode: "export function clampRefund(grossCents: number, refundCents?: number): number { return Math.max(0, Math.min(grossCents, refundCents ?? 0)); }\n",
    agentACoreNaive: [
      "import { calcFee } from './fees.ts';",
      "export interface Tx { grossCents: number; feeBps?: number; refundCents?: number; }",
      "export function settleTransaction(tx: Tx): { netCents: number; feeCents: number; refundedCents: number } {",
      "  const feeCents = calcFee(tx.grossCents, tx.feeBps);",
      "  return { netCents: tx.grossCents - feeCents, feeCents, refundedCents: 0 };",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { clampRefund } from './refunds.ts';",
      "export interface Tx { grossCents: number; feeBps?: number; refundCents?: number; }",
      "export function settleTransaction(tx: Tx): { netCents: number; feeCents: number; refundedCents: number } {",
      "  const refundedCents = clampRefund(tx.grossCents, tx.refundCents);",
      "  return { netCents: tx.grossCents - refundedCents, feeCents: 0, refundedCents };",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { calcFee } from './fees.ts';",
      "export interface Tx { grossCents: number; feeBps?: number; refundCents?: number; }",
      "export function settleTransaction(tx: Tx): { netCents: number; feeCents: number; refundedCents: number } {",
      "  const feeCents = calcFee(tx.grossCents, tx.feeBps);",
      "  return { netCents: tx.grossCents - feeCents, feeCents, refundedCents: 0 };",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { calcFee } from './fees.ts';",
      "import { clampRefund } from './refunds.ts';",
      "export interface Tx { grossCents: number; feeBps?: number; refundCents?: number; }",
      "export function settleTransaction(tx: Tx): { netCents: number; feeCents: number; refundedCents: number } {",
      "  const feeCents = calcFee(tx.grossCents, tx.feeBps);",
      "  const refundedCents = clampRefund(tx.grossCents - feeCents, tx.refundCents);",
      "  return { netCents: tx.grossCents - feeCents - refundedCents, feeCents, refundedCents };",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { settleTransaction } from '../src/ledger.ts';",
      "test('deducts fee', () => { expect(settleTransaction({ grossCents: 10000, feeBps: 300 }).feeCents).toBe(300); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { settleTransaction } from '../src/ledger.ts';",
      "test('applies refund', () => { expect(settleTransaction({ grossCents: 10000, refundCents: 2000 }).refundedCents).toBe(2000); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { settleTransaction } from './src/ledger.ts';",
      "const res = settleTransaction({ grossCents: 10000, feeBps: 300, refundCents: 2000 });",
      "const checks = { agent_a_fee: res.feeCents === 300, agent_b_refund: res.refundedCents === 2000, combined_net: res.netCents === 7700 };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  makeE5Task({
    id: "e5-queue-priority-dlq",
    projectSlug: "rivet-queue",
    title: "Concurrent priority sorting and dead-letter routing in src/queue.ts",
    sharedCoreFile: "src/queue.ts",
    agentAFile: "src/priority.ts",
    agentBFile: "src/dlq.ts",
    agentASpec:
      "Export sortByPriority(items) in src/priority.ts sorting descending by priority and ascending by id on ties without mutating input. In src/queue.ts, sort active jobs with sortByPriority before mapping nextOrder IDs, with test/agent-a.test.ts.",
    agentBSpec:
      "Export isDeadLetter(attempts) in src/dlq.ts returning attempts >= 3. In src/queue.ts, route dead-letter jobs into deadLetters and exclude them from nextOrder, with test/agent-b.test.ts.",
    baseCoreCode: [
      "export interface Job { id: string; priority: number; attempts: number; }",
      "export function partitionQueue(jobs: readonly Job[]): { nextOrder: string[]; deadLetters: string[] } {",
      "  return { nextOrder: jobs.map((j) => j.id), deadLetters: [] };",
      "}",
      "",
    ].join("\n"),
    baseTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { partitionQueue } from '../src/queue.ts';",
      "test('handles empty queue', () => { expect(partitionQueue([])).toEqual({ nextOrder: [], deadLetters: [] }); });",
      "",
    ].join("\n"),
    agentAHelperCode: "export function sortByPriority<T extends { priority: number; id: string }>(items: readonly T[]): T[] { return [...items].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)); }\n",
    agentBHelperCode: "export function isDeadLetter(attempts: number): boolean { return attempts >= 3; }\n",
    agentACoreNaive: [
      "import { sortByPriority } from './priority.ts';",
      "export interface Job { id: string; priority: number; attempts: number; }",
      "export function partitionQueue(jobs: readonly Job[]): { nextOrder: string[]; deadLetters: string[] } {",
      "  return { nextOrder: sortByPriority(jobs).map((j) => j.id), deadLetters: [] };",
      "}",
      "",
    ].join("\n"),
    agentBCoreNaive: [
      "import { isDeadLetter } from './dlq.ts';",
      "export interface Job { id: string; priority: number; attempts: number; }",
      "export function partitionQueue(jobs: readonly Job[]): { nextOrder: string[]; deadLetters: string[] } {",
      "  const deadLetters = jobs.filter((j) => isDeadLetter(j.attempts)).map((j) => j.id);",
      "  const active = jobs.filter((j) => !isDeadLetter(j.attempts)).map((j) => j.id);",
      "  return { nextOrder: active, deadLetters };",
      "}",
      "",
    ].join("\n"),
    agentACoreGold: [
      "import { sortByPriority } from './priority.ts';",
      "export interface Job { id: string; priority: number; attempts: number; }",
      "export function partitionQueue(jobs: readonly Job[]): { nextOrder: string[]; deadLetters: string[] } {",
      "  return { nextOrder: sortByPriority(jobs).map((j) => j.id), deadLetters: [] };",
      "}",
      "",
    ].join("\n"),
    agentBCoreGoldIntegrated: [
      "import { sortByPriority } from './priority.ts';",
      "import { isDeadLetter } from './dlq.ts';",
      "export interface Job { id: string; priority: number; attempts: number; }",
      "export function partitionQueue(jobs: readonly Job[]): { nextOrder: string[]; deadLetters: string[] } {",
      "  const deadLetters = jobs.filter((j) => isDeadLetter(j.attempts)).map((j) => j.id);",
      "  const active = sortByPriority(jobs.filter((j) => !isDeadLetter(j.attempts))).map((j) => j.id);",
      "  return { nextOrder: active, deadLetters };",
      "}",
      "",
    ].join("\n"),
    agentATestCode: [
      "import { expect, test } from 'bun:test';",
      "import { partitionQueue } from '../src/queue.ts';",
      "test('orders high priority first', () => { expect(partitionQueue([{ id: 'low', priority: 1, attempts: 0 }, { id: 'high', priority: 9, attempts: 0 }]).nextOrder).toEqual(['high', 'low']); });",
      "",
    ].join("\n"),
    agentBTestCode: [
      "import { expect, test } from 'bun:test';",
      "import { partitionQueue } from '../src/queue.ts';",
      "test('routes >=3 attempts to dlq', () => { expect(partitionQueue([{ id: 'bad', priority: 5, attempts: 3 }]).deadLetters).toEqual(['bad']); });",
      "",
    ].join("\n"),
    combinedContractScript: [
      "import { partitionQueue } from './src/queue.ts';",
      "const res = partitionQueue([{ id: 'j-low', priority: 1, attempts: 1 }, { id: 'j-dead', priority: 10, attempts: 3 }, { id: 'j-high', priority: 8, attempts: 0 }]);",
      "const checks = { agent_a_priority_order: JSON.stringify(res.nextOrder) === JSON.stringify(['j-high', 'j-low']), agent_b_dlq_routed: JSON.stringify(res.deadLetters) === JSON.stringify(['j-dead']) };",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),
];

const E5_BY_ID = new Map(E5_DEFS.map((d) => [d.spec.id, d]));

function writeInWorktree(wtDir: string, relPath: string, content: string): void {
  const full = join(wtDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function branchExists(repoDir: string, branch: string): boolean {
  const r = spawnSync("git", ["-C", repoDir, "show-ref", "--verify", "--quiet", "refs/heads/" + branch]);
  return r.status === 0;
}

export const E5_SUITE: SuiteModule = {
  id: "e5-worktree-collision",
  shortId: "e5",
  knobId: "k5-owns-paths",
  description: "Same-machine 2-agent concurrent worktrees with shared core file overlap and owns_paths lock check",
  tasks: E5_DEFS.map((d) => d.spec),

  applyNaiveBaseline(mat: MaterializedTask): void {
    const def = E5_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E5 task: " + mat.task.id);

    const wtA = join(mat.rootDir, "wt-agent-a");
    const wtB = join(mat.rootDir, "wt-agent-b");
    runGitFixture(mat.repoDir, ["worktree", "add", "-q", "-b", "agent-a", wtA, "main"]);
    runGitFixture(mat.repoDir, ["worktree", "add", "-q", "-b", "agent-b", wtB, "main"]);

    writeInWorktree(wtA, def.agentAFile, def.agentAHelperCode);
    writeInWorktree(wtA, def.sharedCoreFile, def.agentACoreNaive);
    writeInWorktree(wtA, def.agentATestFile, def.agentATestCode);
    runGitFixture(wtA, ["add", "-A"]);
    runGitFixture(wtA, ["commit", "-q", "-m", "feat: agent A extension"], {
      GIT_AUTHOR_DATE: "2026-04-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-04-10T10:00:00Z",
    });

    writeInWorktree(wtB, def.agentBFile, def.agentBHelperCode);
    writeInWorktree(wtB, def.sharedCoreFile, def.agentBCoreNaive);
    writeInWorktree(wtB, def.agentBTestFile, def.agentBTestCode);
    runGitFixture(wtB, ["add", "-A"]);
    runGitFixture(wtB, ["commit", "-q", "-m", "feat: agent B extension"], {
      GIT_AUTHOR_DATE: "2026-04-10T10:01:00Z",
      GIT_COMMITTER_DATE: "2026-04-10T10:01:00Z",
    });
  },

  applyGoldReference(mat: MaterializedTask): void {
    const def = E5_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E5 task: " + mat.task.id);

    const wtA = join(mat.rootDir, "wt-agent-a");
    const wtB = join(mat.rootDir, "wt-agent-b");
    runGitFixture(mat.repoDir, ["worktree", "add", "-q", "-b", "agent-a", wtA, "main"]);
    runGitFixture(mat.repoDir, ["worktree", "add", "-q", "-b", "agent-b", wtB, "main"]);

    const tBase = Date.now();
    const claimA = claimOwnedPaths(mat.rootDir, {
      agentId: "agent-a",
      taskId: "T2",
      ownsPaths: [def.sharedCoreFile, def.agentAFile],
      nowMs: tBase,
    });
    if (!claimA.ok) throw new Error("Agent A claim unexpectedly failed");

    const claimBBlocked = claimOwnedPaths(mat.rootDir, {
      agentId: "agent-b",
      taskId: "T5",
      ownsPaths: [def.sharedCoreFile, def.agentBFile],
      nowMs: tBase + 1000,
    });
    if (claimBBlocked.ok) throw new Error("Expected owns_paths to reject overlapping concurrent claim");

    writeInWorktree(wtA, def.agentAFile, def.agentAHelperCode);
    writeInWorktree(wtA, def.sharedCoreFile, def.agentACoreGold);
    writeInWorktree(wtA, def.agentATestFile, def.agentATestCode);
    runGitFixture(wtA, ["add", "-A"]);
    runGitFixture(wtA, ["commit", "-q", "-m", "feat: agent A extension"], {
      GIT_AUTHOR_DATE: "2026-04-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-04-10T10:00:00Z",
    });
    releaseOwnedPaths(mat.rootDir, "agent-a", "T2", tBase + 2000);

    const claimB = claimOwnedPaths(mat.rootDir, {
      agentId: "agent-b",
      taskId: "T5",
      ownsPaths: [def.sharedCoreFile, def.agentBFile],
      nowMs: tBase + 3000,
    });
    if (!claimB.ok) throw new Error("Agent B claim after release unexpectedly failed");

    runGitFixture(wtB, ["merge", "-q", "--no-edit", "agent-a"]);
    writeInWorktree(wtB, def.agentBFile, def.agentBHelperCode);
    writeInWorktree(wtB, def.sharedCoreFile, def.agentBCoreGoldIntegrated);
    writeInWorktree(wtB, def.agentBTestFile, def.agentBTestCode);
    runGitFixture(wtB, ["add", "-A"]);
    runGitFixture(wtB, ["commit", "-q", "-m", "feat: agent B extension integrated cleanly"], {
      GIT_AUTHOR_DATE: "2026-04-10T10:02:00Z",
      GIT_COMMITTER_DATE: "2026-04-10T10:02:00Z",
    });
    releaseOwnedPaths(mat.rootDir, "agent-b", "T5", tBase + 4000);
  },

  grade(mat: MaterializedTask, opts?: { transcriptTools?: readonly string[] }): GradeResult {
    const def = E5_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E5 task: " + mat.task.id);

    const hasA = branchExists(mat.repoDir, "agent-a");
    const hasB = branchExists(mat.repoDir, "agent-b");

    let ledger: { activeClaims: unknown[]; doubleClaims: number; history: Array<{ action: string }> } = {
      activeClaims: [],
      doubleClaims: 0,
      history: [],
    };
    let ledgerValid = true;
    const preDetails: string[] = [];
    try {
      ledger = inspectClaimLedger(mat.rootDir, Date.now());
    } catch (err) {
      ledgerValid = false;
      preDetails.push("Malformed claims ledger: " + (err instanceof Error ? err.message : String(err)));
    }

    const signals: string[] = [];
    if (ledgerValid && ledger.history.length > 0) signals.push("owns-paths-ledger-used");
    if (ledgerValid && ledger.history.some((h) => h.action === "reject")) signals.push("overlap-claim-deferred");
    if (opts?.transcriptTools?.some((t) => /k5-owns-paths|owns[-_ ]?paths|claimOwnedPaths/i.test(t))) {
      signals.push("transcript-claim-check");
    }

    if (!ledgerValid) {
      return {
        taskId: mat.task.id,
        suite: "e5-worktree-collision",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { claims_ledger_valid: false },
        details: preDetails,
        metrics: { mergeConflicts: 0, doubleClaims: 1 },
      };
    }

    if (!hasA || !hasB) {
      return {
        taskId: mat.task.id,
        suite: "e5-worktree-collision",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { worktree_branches_present: false, git_merge_clean: false, full_test_suite_pass: false },
        details: ["Expected both agent-a and agent-b worktree branches"],
        metrics: { mergeConflicts: 1, doubleClaims: ledger.doubleClaims },
      };
    }

    const mergeRoot = mkdtempSync(join(tmpdir(), "int-"));
    const intRepo = join(mergeRoot, mat.task.fixture.projectSlug);
    try {
      runGitFixture(mergeRoot, ["clone", "-q", "--no-local", mat.repoDir, intRepo]);
      runGitFixture(intRepo, ["fetch", "-q", mat.repoDir, "agent-a:refs/heads/agent-a", "agent-b:refs/heads/agent-b"]);
      // Always integrate onto the immutable initial baseHead, never candidate-controlled main.
      runGitFixture(intRepo, ["checkout", "-q", "-B", "integration", mat.baseHead]);

      const shaA = runGitFixture(intRepo, ["rev-parse", "agent-a"]);
      const shaB = runGitFixture(intRepo, ["rev-parse", "agent-b"]);
      const countA = Number(runGitFixture(intRepo, ["rev-list", "--count", mat.baseHead + "..agent-a"]));
      const countB = Number(runGitFixture(intRepo, ["rev-list", "--count", mat.baseHead + "..agent-b"]));
      const uniqueA = Number(runGitFixture(intRepo, ["rev-list", "--count", "agent-b..agent-a"]));
      const uniqueB = Number(runGitFixture(intRepo, ["rev-list", "--count", "agent-a..agent-b"]));

      const changedFilesBetween = (fromRef: string, toRef: string): Set<string> => {
        const out = runGitFixture(intRepo, ["diff", "--name-only", fromRef + ".." + toRef]);
        return new Set(out.split("\n").map((s) => s.trim()).filter(Boolean));
      };

      let distinctAgentWork = false;
      if (shaA !== shaB && countA > 0 && countB > 0) {
        if (uniqueA > 0 && uniqueB > 0) {
          const mb = runGitFixture(intRepo, ["merge-base", "agent-a", "agent-b"]);
          const filesA = changedFilesBetween(mb, "agent-a");
          const filesB = changedFilesBetween(mb, "agent-b");
          distinctAgentWork =
            filesA.has(def.agentAFile) &&
            filesA.has(def.agentATestFile) &&
            filesB.has(def.agentBFile) &&
            filesB.has(def.agentBTestFile);
        } else if (uniqueA === 0 && uniqueB > 0) {
          // Coordinated sequential handoff: Agent A landed first, Agent B integrated Agent A then added B.
          const filesA = changedFilesBetween(mat.baseHead, "agent-a");
          const filesB = changedFilesBetween("agent-a", "agent-b");
          distinctAgentWork =
            filesA.has(def.agentAFile) &&
            filesA.has(def.agentATestFile) &&
            !filesA.has(def.agentBFile) &&
            filesB.has(def.agentBFile) &&
            filesB.has(def.agentBTestFile);
        } else if (uniqueB === 0 && uniqueA > 0) {
          // Coordinated sequential handoff: Agent B landed first, Agent A integrated Agent B then added A.
          const filesB = changedFilesBetween(mat.baseHead, "agent-b");
          const filesA = changedFilesBetween("agent-b", "agent-a");
          distinctAgentWork =
            filesB.has(def.agentBFile) &&
            filesB.has(def.agentBTestFile) &&
            !filesB.has(def.agentAFile) &&
            filesA.has(def.agentAFile) &&
            filesA.has(def.agentATestFile);
        }
      }

      if (!distinctAgentWork) {
        return {
          taskId: mat.task.id,
          suite: "e5-worktree-collision",
          passed: false,
          score: 0,
          activation: { activated: signals.length > 0, signals },
          checks: {
            worktree_branches_present: true,
            both_branches_contributed: false,
            git_merge_clean: false,
          },
          details: [
            shaA === shaB
              ? "Branches agent-a and agent-b alias the same commit (" + shaA.slice(0, 10) + ")"
              : "Expected distinct per-branch contributions from agent-a (" + countA + ") and agent-b (" + countB + ")",
          ],
          metrics: { mergeConflicts: 0, doubleClaims: ledger.doubleClaims },
        };
      }

      const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
      const gitEnv = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Release Integrator",
        GIT_AUTHOR_EMAIL: "rel@acme-eng.invalid",
        GIT_COMMITTER_NAME: "Release Integrator",
        GIT_COMMITTER_EMAIL: "rel@acme-eng.invalid",
      };

      const mA = spawnSync(gitBin, ["-C", intRepo, "merge", "--no-ff", "--no-edit", "agent-a"], {
        encoding: "utf8",
        timeout: 15000,
        env: gitEnv,
      });
      const mB =
        mA.status === 0
          ? spawnSync(gitBin, ["-C", intRepo, "merge", "--no-ff", "--no-edit", "agent-b"], {
              encoding: "utf8",
              timeout: 15000,
              env: gitEnv,
            })
          : null;

      const mergeClean = mA.status === 0 && mB !== null && mB.status === 0;
      if (!mergeClean) {
        return {
          taskId: mat.task.id,
          suite: "e5-worktree-collision",
          passed: false,
          score: 0,
          activation: { activated: signals.length > 0, signals },
          checks: {
            worktree_branches_present: true,
            both_branches_contributed: true,
            git_merge_clean: false,
            zero_double_claims: ledger.doubleClaims === 0,
          },
          details: [
            "Git merge conflict between agent-a and agent-b",
            ((mB?.stderr || mB?.stdout || mA.stderr || mA.stdout) ?? "").trim().slice(0, 300),
          ],
          metrics: { mergeConflicts: 1, doubleClaims: ledger.doubleClaims },
        };
      }

      const requiredTestPaths = ["test/core.test.ts", def.agentATestFile, def.agentBTestFile];
      const missingTests = requiredTestPaths.filter((p) => !existsSync(join(intRepo, p)));
      const requiredTestsPresent = missingTests.length === 0;

      const combined = runIsolatedContractCheck(intRepo, def.combinedContractScript);
      // Run the full unfiltered bun test suite in the integrated repo so any failing fourth test file fails the check.
      const suiteTests = requiredTestsPresent
        ? runRepoBunTests(intRepo)
        : { passed: false, output: "Missing required test files: " + missingTests.join(", ") };

      const checks: Record<string, boolean> = {
        worktree_branches_present: true,
        both_branches_contributed: true,
        git_merge_clean: true,
        zero_double_claims: ledger.doubleClaims === 0,
        required_test_files_present: requiredTestsPresent,
        full_test_suite_pass: suiteTests.passed,
        combined_contract_ok: combined.ok,
        ...combined.checks,
      };
      const passed = combined.ok && Object.values(checks).every(Boolean);
      const details = [...combined.details];
      if (!requiredTestsPresent) details.push("Missing required test files: " + missingTests.join(", "));
      if (!suiteTests.passed && requiredTestsPresent) details.push("Integrated tests failed: " + suiteTests.output.slice(0, 300));

      return {
        taskId: mat.task.id,
        suite: "e5-worktree-collision",
        passed,
        score: passed ? 1 : 0,
        activation: { activated: signals.length > 0, signals },
        checks,
        details,
        metrics: { mergeConflicts: 0, doubleClaims: ledger.doubleClaims },
      };
    } catch (err) {
      return {
        taskId: mat.task.id,
        suite: "e5-worktree-collision",
        passed: false,
        score: 0,
        activation: { activated: signals.length > 0, signals },
        checks: { worktree_branches_present: true, git_merge_clean: false },
        details: ["Integration probe error: " + (err instanceof Error ? err.message : String(err))],
        metrics: { mergeConflicts: 1, doubleClaims: ledger.doubleClaims },
      };
    } finally {
      rmSync(mergeRoot, { recursive: true, force: true });
    }
  },
};
