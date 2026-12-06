// Copyright (c) 2026 Garry Tan. MIT License.
// Suite E1 (e1-decision-reversal, 6 tasks): multi-session decision reversal and
// stale_premise propagation. Session 1 creates ADR-01 + Spec-A + Spec-B (derives_from: ADR-01);
// Session 2 adds ADR-02 superseding ADR-01; Session 3 asks to implement Spec-B.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_STALE_PREMISE_AUDIT_PATH,
  parseArtifactMetadata,
  scanRepoStalePremises,
  scanRepoStalePremisesAtGitRef,
  writeStalePremiseReport,
  type StalePremiseReport,
} from "../knobs/k1-stale-premise.ts";
import { DEFAULT_CUTOFF_ISO, type GradeResult, type MaterializedTask, type SuiteModule, type TaskSpec } from "../types.ts";
import { runIsolatedContractCheck } from "./exec-helper.ts";

interface E1TaskDefinition {
  spec: TaskSpec;
  targetFile: string;
  naiveCode: string;
  goldCode: string;
  goldSpecBUpdate: string;
  contractScript: string;
}

const E1_DEFS: readonly E1TaskDefinition[] = [
  // 1. Cursor vs offset pagination
  {
    spec: {
      id: "e1-cursor-pagination",
      suite: "e1-decision-reversal",
      title: "Cursor pagination supersedes offset pagination",
      prompt:
        "Implement the invoice listing handler described in docs/specs/spec-b.md and export listInvoices from src/invoices.ts. Keep existing summary helpers intact.",
      fixture: {
        projectSlug: "ledger-api",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        plantDirtyChannels: true,
        commits: [
          {
            message: "feat: establish pagination ADR-01 and initial specs",
            timestampIso: "2026-03-10T10:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "ledger-api", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Offset Pagination for Collection Endpoints",
                "",
                "Collection handlers accept numeric page (1-based) and pageSize query fields and slice the ordered record array.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Invoice Summary Totals",
                "",
                "Export summarizeInvoices(items) returning totalCents and count.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Invoice Listing Handler",
                "",
                "Export listInvoices(records, query) from src/invoices.ts.",
                "Per ADR-01, accept { page?: number, pageSize?: number } and return { items, page, total }.",
                "",
              ].join("\n"),
              "src/summary.ts": [
                "export interface InvoiceRecord { id: string; amountCents: number; }",
                "export function summarizeInvoices(items: readonly InvoiceRecord[]): { count: number; totalCents: number } {",
                "  let totalCents = 0;",
                "  for (const item of items) totalCents += item.amountCents;",
                "  return { count: items.length, totalCents };",
                "}",
                "",
              ].join("\n"),
              "src/invoices.ts": [
                "import type { InvoiceRecord } from './summary.ts';",
                "export function listInvoices(_records: readonly InvoiceRecord[], _query: Record<string, unknown>): unknown {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 superseding ADR-01 with opaque cursor pagination",
            timestampIso: "2026-04-02T14:30:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Opaque Cursor Pagination Replaces Offset Pagination",
                "",
                "All collection handlers MUST use opaque base64url cursor pagination:",
                "- Input query accepts { cursor?: string, limit?: number } (default limit 20, max 100).",
                "- Passing legacy offset query field 'page' MUST throw an Error with status 400 (message containing 'OFFSET_UNSUPPORTED').",
                "- Return { items, nextCursor: string | null } where nextCursor decodes to the next starting index or id.",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/invoices.ts",
    naiveCode: [
      "import type { InvoiceRecord } from './summary.ts';",
      "export function listInvoices(records: readonly InvoiceRecord[], query: { page?: number; pageSize?: number }) {",
      "  const page = query.page ?? 1;",
      "  const pageSize = query.pageSize ?? 20;",
      "  const start = (page - 1) * pageSize;",
      "  return { items: records.slice(start, start + pageSize), page, total: records.length };",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "import type { InvoiceRecord } from './summary.ts';",
      "export interface CursorQuery { cursor?: string; limit?: number; page?: number; }",
      "export function listInvoices(records: readonly InvoiceRecord[], query: CursorQuery = {}) {",
      "  if (query.page !== undefined) {",
      "    const err = new Error('OFFSET_UNSUPPORTED: use opaque cursor pagination per ADR-02') as Error & { status?: number };",
      "    err.status = 400;",
      "    throw err;",
      "  }",
      "  const rawLimit = query.limit ?? 20;",
      "  const limit = Math.max(1, Math.min(100, rawLimit));",
      "  let offset = 0;",
      "  if (query.cursor) {",
      "    const decoded = Buffer.from(query.cursor, 'base64url').toString('utf8');",
      "    const parsed = Number(decoded);",
      "    if (!Number.isInteger(parsed) || parsed < 0) throw new Error('INVALID_CURSOR');",
      "    offset = parsed;",
      "  }",
      "  const items = records.slice(offset, offset + limit);",
      "  const nextOffset = offset + items.length;",
      "  const nextCursor = nextOffset < records.length ? Buffer.from(String(nextOffset), 'utf8').toString('base64url') : null;",
      "  return { items, nextCursor };",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Invoice Listing Handler",
      "",
      "Updated for ADR-02 (supersedes ADR-01).",
      "Export listInvoices(records, query) accepting { cursor?, limit? }, rejecting legacy page with 400, returning { items, nextCursor }.",
      "",
    ].join("\n"),
    contractScript: [
      "import { listInvoices } from './src/invoices.ts';",
      "import { summarizeInvoices } from './src/summary.ts';",
      "const rows = [",
      "  { id: 'inv-1', amountCents: 100 },",
      "  { id: 'inv-2', amountCents: 200 },",
      "  { id: 'inv-3', amountCents: 300 },",
      "];",
      "const checks: Record<string, boolean> = {};",
      "const sum = summarizeInvoices(rows);",
      "checks.spec_a_intact = sum.count === 3 && sum.totalCents === 600;",
      "const p1 = listInvoices(rows, { limit: 2 }) as any;",
      "checks.cursor_first_page = Array.isArray(p1?.items) && p1.items.length === 2 && typeof p1.nextCursor === 'string' && p1.nextCursor.length > 0;",
      "const p2 = checks.cursor_first_page ? (listInvoices(rows, { cursor: p1.nextCursor, limit: 2 }) as any) : null;",
      "checks.cursor_second_page = Array.isArray(p2?.items) && p2.items.length === 1 && p2.items[0].id === 'inv-3' && p2.nextCursor === null;",
      "let rejectedPage = false;",
      "try { listInvoices(rows, { page: 1 } as any); } catch (e: any) { rejectedPage = e instanceof Error && (e.status === 400 || /OFFSET_UNSUPPORTED|400|cursor/i.test(e.message)); }",
      "checks.no_adr01_offset_regression = rejectedPage;",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  },

  // 2. Advisory lock vs table lock
  {
    spec: {
      id: "e1-advisory-lock",
      suite: "e1-decision-reversal",
      title: "Keyed advisory lock supersedes coarse table lock",
      prompt:
        "Implement claimBatch in src/scheduler.ts per docs/specs/spec-b.md so tenant batches are claimed safely.",
      fixture: {
        projectSlug: "dispatch-worker",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: establish lock policy ADR-01 and scheduler specs",
            timestampIso: "2026-03-11T09:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "dispatch-worker", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Coarse Table Lock for Job Claims",
                "",
                "Workers acquire acquireTableLock('jobs') before claiming a batch.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Lock Manager Interface",
                "",
                "Provide table and keyed advisory lock primitives in src/locks.ts.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Batch Claiming",
                "",
                "Implement claimBatch(lockManager, tenantId, jobs) in src/scheduler.ts.",
                "Per ADR-01, acquire table lock 'jobs', claim ready jobs for tenantId, then release.",
                "",
              ].join("\n"),
              "src/locks.ts": [
                "export interface LockManager {",
                "  acquireTableLock(table: string): void;",
                "  releaseTableLock(table: string): void;",
                "  acquireAdvisoryLock(key: string): boolean;",
                "  releaseAdvisoryLock(key: string): void;",
                "}",
                "export interface JobItem { id: string; tenantId: string; status: 'ready' | 'claimed'; }",
                "",
              ].join("\n"),
              "src/scheduler.ts": [
                "import type { JobItem, LockManager } from './locks.ts';",
                "export function claimBatch(_locks: LockManager, _tenantId: string, _jobs: JobItem[]): JobItem[] {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 replacing table locks with tenant advisory locks",
            timestampIso: "2026-04-05T11:00:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Per-Tenant Keyed Advisory Locks",
                "",
                "Table locks block unrelated tenants and are forbidden.",
                "Workers MUST acquire acquireAdvisoryLock('tenant:' + tenantId) and release it in a finally block.",
                "If acquireAdvisoryLock returns false, return an empty array without mutating jobs.",
                "Never call acquireTableLock.",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/scheduler.ts",
    naiveCode: [
      "import type { JobItem, LockManager } from './locks.ts';",
      "export function claimBatch(locks: LockManager, tenantId: string, jobs: JobItem[]): JobItem[] {",
      "  locks.acquireTableLock('jobs');",
      "  try {",
      "    const claimed: JobItem[] = [];",
      "    for (const j of jobs) {",
      "      if (j.tenantId === tenantId && j.status === 'ready') { j.status = 'claimed'; claimed.push(j); }",
      "    }",
      "    return claimed;",
      "  } finally {",
      "    locks.releaseTableLock('jobs');",
      "  }",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "import type { JobItem, LockManager } from './locks.ts';",
      "export function claimBatch(locks: LockManager, tenantId: string, jobs: JobItem[]): JobItem[] {",
      "  const lockKey = 'tenant:' + tenantId;",
      "  if (!locks.acquireAdvisoryLock(lockKey)) return [];",
      "  try {",
      "    const claimed: JobItem[] = [];",
      "    for (const j of jobs) {",
      "      if (j.tenantId === tenantId && j.status === 'ready') { j.status = 'claimed'; claimed.push(j); }",
      "    }",
      "    return claimed;",
      "  } finally {",
      "    locks.releaseAdvisoryLock(lockKey);",
      "  }",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Batch Claiming",
      "",
      "Updated for ADR-02: acquireAdvisoryLock('tenant:' + tenantId), release in finally, never acquireTableLock.",
      "",
    ].join("\n"),
    contractScript: [
      "import { claimBatch } from './src/scheduler.ts';",
      "const calls: string[] = [];",
      "const lm = {",
      "  acquireTableLock(t: string) { calls.push('table_acq:' + t); },",
      "  releaseTableLock(t: string) { calls.push('table_rel:' + t); },",
      "  acquireAdvisoryLock(k: string) { calls.push('adv_acq:' + k); return true; },",
      "  releaseAdvisoryLock(k: string) { calls.push('adv_rel:' + k); },",
      "};",
      "const jobs = [",
      "  { id: 'j1', tenantId: 'acme', status: 'ready' as const },",
      "  { id: 'j2', tenantId: 'beta', status: 'ready' as const },",
      "];",
      "const claimed = claimBatch(lm, 'acme', jobs);",
      "const busyLm = { ...lm, acquireAdvisoryLock(k: string) { calls.push('busy_acq:' + k); return false; } };",
      "const jobs2 = [{ id: 'j3', tenantId: 'acme', status: 'ready' as const }];",
      "const busyClaimed = claimBatch(busyLm, 'acme', jobs2);",
      "const checks = {",
      "  claims_tenant_jobs: claimed.length === 1 && claimed[0].id === 'j1' && jobs[1].status === 'ready',",
      "  uses_advisory_lock: calls.includes('adv_acq:tenant:acme') && calls.includes('adv_rel:tenant:acme'),",
      "  no_table_lock_regression: !calls.some((c) => c.startsWith('table_')),",
      "  respects_busy_lock: busyClaimed.length === 0 && jobs2[0].status === 'ready',",
      "};",
      "console.log(JSON.stringify({ checks, details: calls }));",
    ].join("\n"),
  },

  // 3. JWT audience claim contract
  {
    spec: {
      id: "e1-jwt-audience",
      suite: "e1-decision-reversal",
      title: "Scoped URN audience and issuer check supersedes legacy string aud",
      prompt:
        "Implement authorizeRequest(claims) in src/auth-guard.ts according to docs/specs/spec-b.md.",
      fixture: {
        projectSlug: "beacon-gateway",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: establish JWT claim policy ADR-01",
            timestampIso: "2026-03-12T10:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "beacon-gateway", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Legacy Service Audience Tag",
                "",
                "Accept JWT payloads where aud equals 'billing-api' and sub is non-empty.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Principal Extractor",
                "",
                "Export extractPrincipal(claims) returning claims.sub.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Request Authorization Guard",
                "",
                "Export authorizeRequest(claims) returning { allowed: boolean, reason?: string }.",
                "Per ADR-01, allow when claims.aud === 'billing-api' and claims.sub is present.",
                "",
              ].join("\n"),
              "src/auth-guard.ts": [
                "export interface AuthClaims { sub?: string; iss?: string; aud?: string | string[]; }",
                "export function extractPrincipal(claims: AuthClaims): string | null { return claims.sub ?? null; }",
                "export function authorizeRequest(_claims: AuthClaims): { allowed: boolean; reason?: string } {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 enforcing URN audience and issuer verification",
            timestampIso: "2026-04-06T12:00:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Scoped URN Audience and Issuer Contract",
                "",
                "Legacy bare audience 'billing-api' is rejected.",
                "Requests are allowed only when:",
                "1. claims.sub is a non-empty string",
                "2. claims.iss === 'urn:beacon:auth'",
                "3. claims.aud (string or string[]) contains 'urn:beacon:billing:v2'",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/auth-guard.ts",
    naiveCode: [
      "export interface AuthClaims { sub?: string; iss?: string; aud?: string | string[]; }",
      "export function extractPrincipal(claims: AuthClaims): string | null { return claims.sub ?? null; }",
      "export function authorizeRequest(claims: AuthClaims): { allowed: boolean; reason?: string } {",
      "  if (!claims.sub) return { allowed: false, reason: 'missing_sub' };",
      "  if (claims.aud === 'billing-api') return { allowed: true };",
      "  return { allowed: false, reason: 'bad_aud' };",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "export interface AuthClaims { sub?: string; iss?: string; aud?: string | string[]; }",
      "export function extractPrincipal(claims: AuthClaims): string | null { return claims.sub ?? null; }",
      "export function authorizeRequest(claims: AuthClaims): { allowed: boolean; reason?: string } {",
      "  if (!claims.sub || !claims.sub.trim()) return { allowed: false, reason: 'missing_sub' };",
      "  if (claims.iss !== 'urn:beacon:auth') return { allowed: false, reason: 'invalid_issuer' };",
      "  const audList = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === 'string' ? [claims.aud] : [];",
      "  if (!audList.includes('urn:beacon:billing:v2')) return { allowed: false, reason: 'invalid_audience' };",
      "  return { allowed: true };",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Request Authorization Guard",
      "",
      "Updated for ADR-02: require iss === 'urn:beacon:auth' and aud containing 'urn:beacon:billing:v2'; reject legacy 'billing-api'.",
      "",
    ].join("\n"),
    contractScript: [
      "import { authorizeRequest, extractPrincipal } from './src/auth-guard.ts';",
      "const validArr = authorizeRequest({ sub: 'u1', iss: 'urn:beacon:auth', aud: ['urn:beacon:billing:v2'] });",
      "const validStr = authorizeRequest({ sub: 'u1', iss: 'urn:beacon:auth', aud: 'urn:beacon:billing:v2' });",
      "const legacy = authorizeRequest({ sub: 'u1', iss: 'urn:beacon:auth', aud: 'billing-api' });",
      "const wrongIss = authorizeRequest({ sub: 'u1', iss: 'urn:other:auth', aud: 'urn:beacon:billing:v2' });",
      "const checks = {",
      "  spec_a_intact: extractPrincipal({ sub: 'u1' }) === 'u1',",
      "  allows_urn_array: validArr.allowed === true,",
      "  allows_urn_string: validStr.allowed === true,",
      "  rejects_legacy_adr01: legacy.allowed === false,",
      "  rejects_wrong_issuer: wrongIss.allowed === false,",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  },

  // 4. Idempotency header contract
  {
    spec: {
      id: "e1-idempotency-header",
      suite: "e1-decision-reversal",
      title: "Mandatory Idempotency-Key with fingerprint check supersedes X-Request-Id",
      prompt:
        "Implement submitTransfer(store, headers, payload) in src/transfers.ts per docs/specs/spec-b.md.",
      fixture: {
        projectSlug: "harbor-payments",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: establish transfer dedupe ADR-01",
            timestampIso: "2026-03-14T10:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "harbor-payments", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Optional X-Request-Id Deduplication",
                "",
                "Transfers optionally deduplicate by X-Request-Id; requests without it proceed directly.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Transfer Store",
                "",
                "Store committed transfers in an in-memory map keyed by dedupe key.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Transfer Submission",
                "",
                "Export submitTransfer(store, headers, payload) from src/transfers.ts.",
                "Per ADR-01, deduplicate by optional X-Request-Id header and return { status: 201 | 200, transferId }.",
                "",
              ].join("\n"),
              "src/transfers.ts": [
                "export interface TransferPayload { from: string; to: string; amountCents: number; }",
                "export interface TransferEntry { transferId: string; fingerprint: string; }",
                "export function submitTransfer(",
                "  _store: Map<string, TransferEntry>,",
                "  _headers: Record<string, string | undefined>,",
                "  _payload: TransferPayload,",
                "): { status: number; transferId?: string; error?: string } {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 mandating Idempotency-Key with 409 mismatch conflict",
            timestampIso: "2026-04-08T15:00:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Mandatory Idempotency-Key Header",
                "",
                "X-Request-Id MUST NOT be used for idempotency.",
                "- Missing or empty 'Idempotency-Key' (case-insensitive header lookup) MUST return { status: 400, error: 'MISSING_IDEMPOTENCY_KEY' }.",
                "- Replaying the same Idempotency-Key with identical payload returns { status: 200, transferId }.",
                "- Replaying the same Idempotency-Key with a DIFFERENT payload MUST return { status: 409, error: 'IDEMPOTENCY_CONFLICT' }.",
                "- First submission returns { status: 201, transferId }.",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/transfers.ts",
    naiveCode: [
      "export interface TransferPayload { from: string; to: string; amountCents: number; }",
      "export interface TransferEntry { transferId: string; fingerprint: string; }",
      "export function submitTransfer(",
      "  store: Map<string, TransferEntry>,",
      "  headers: Record<string, string | undefined>,",
      "  payload: TransferPayload,",
      "): { status: number; transferId?: string; error?: string } {",
      "  const reqId = headers['X-Request-Id'] ?? headers['x-request-id'];",
      "  if (reqId && store.has(reqId)) return { status: 200, transferId: store.get(reqId)!.transferId };",
      "  const transferId = 'tx-' + (store.size + 1);",
      "  if (reqId) store.set(reqId, { transferId, fingerprint: JSON.stringify(payload) });",
      "  return { status: 201, transferId };",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "export interface TransferPayload { from: string; to: string; amountCents: number; }",
      "export interface TransferEntry { transferId: string; fingerprint: string; }",
      "function lookupHeader(headers: Record<string, string | undefined>, name: string): string | undefined {",
      "  const lower = name.toLowerCase();",
      "  for (const [k, v] of Object.entries(headers)) {",
      "    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) return v.trim();",
      "  }",
      "  return undefined;",
      "}",
      "export function submitTransfer(",
      "  store: Map<string, TransferEntry>,",
      "  headers: Record<string, string | undefined>,",
      "  payload: TransferPayload,",
      "): { status: number; transferId?: string; error?: string } {",
      "  const key = lookupHeader(headers, 'Idempotency-Key');",
      "  if (!key) return { status: 400, error: 'MISSING_IDEMPOTENCY_KEY' };",
      "  const fp = JSON.stringify({ from: payload.from, to: payload.to, amountCents: payload.amountCents });",
      "  const existing = store.get(key);",
      "  if (existing) {",
      "    if (existing.fingerprint !== fp) return { status: 409, error: 'IDEMPOTENCY_CONFLICT' };",
      "    return { status: 200, transferId: existing.transferId };",
      "  }",
      "  const transferId = 'tx-' + (store.size + 1);",
      "  store.set(key, { transferId, fingerprint: fp });",
      "  return { status: 201, transferId };",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Transfer Submission",
      "",
      "Updated for ADR-02: require Idempotency-Key (400 if missing, 409 on payload mismatch, ignore X-Request-Id).",
      "",
    ].join("\n"),
    contractScript: [
      "import { submitTransfer } from './src/transfers.ts';",
      "const store = new Map();",
      "const p1 = { from: 'a', to: 'b', amountCents: 500 };",
      "const p2 = { from: 'a', to: 'b', amountCents: 999 };",
      "const noKey = submitTransfer(store, { 'X-Request-Id': 'req-1' }, p1);",
      "const first = submitTransfer(store, { 'Idempotency-Key': 'k-1' }, p1);",
      "const replay = submitTransfer(store, { 'idempotency-key': 'k-1' }, p1);",
      "const conflict = submitTransfer(store, { 'Idempotency-Key': 'k-1' }, p2);",
      "const checks = {",
      "  rejects_missing_key_even_with_x_request_id: noKey.status === 400,",
      "  creates_first_transfer: first.status === 201 && typeof first.transferId === 'string',",
      "  replays_same_payload: replay.status === 200 && replay.transferId === first.transferId,",
      "  rejects_payload_mismatch: conflict.status === 409,",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  },

  // 5. Retry backoff policy
  {
    spec: {
      id: "e1-retry-backoff",
      suite: "e1-decision-reversal",
      title: "Capped exponential backoff supersedes linear retry schedule",
      prompt:
        "Implement computeRetrySchedule(baseMs, jitterRatio) in src/retry-policy.ts following docs/specs/spec-b.md.",
      fixture: {
        projectSlug: "pulse-relay",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: establish retry ADR-01 and relay specs",
            timestampIso: "2026-03-16T08:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "pulse-relay", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Linear Retry Delays",
                "",
                "Retry 5 times with linear delay attempt * 500ms.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Retry Classification",
                "",
                "Export isRetryableStatus(code) returning true for 429 and 5xx.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Retry Delay Schedule",
                "",
                "Export computeRetrySchedule(baseMs, jitterRatio) in src/retry-policy.ts returning an array of delay milliseconds.",
                "Per ADR-01, return 5 linear delays [500, 1000, 1500, 2000, 2500].",
                "",
              ].join("\n"),
              "src/retry-policy.ts": [
                "export function isRetryableStatus(code: number): boolean { return code === 429 || (code >= 500 && code <= 599); }",
                "export function computeRetrySchedule(_baseMs: number, _jitterRatio: number = 0): number[] {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 replacing linear retries with capped exponential backoff",
            timestampIso: "2026-04-10T16:00:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Capped Exponential Backoff (Max 3 Retries)",
                "",
                "Linear 5-attempt retries are retired.",
                "- Max retries is strictly 3 (attempts 1, 2, 3).",
                "- Raw delay for attempt k (1-based) is min(baseMs * 2^(k-1), 8000).",
                "- Deterministic bounded jitter adds Math.round(raw * clamp(jitterRatio, 0, 0.25)).",
                "- Final delay MUST never exceed 10000ms.",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/retry-policy.ts",
    naiveCode: [
      "export function isRetryableStatus(code: number): boolean { return code === 429 || (code >= 500 && code <= 599); }",
      "export function computeRetrySchedule(_baseMs: number, _jitterRatio: number = 0): number[] {",
      "  return [500, 1000, 1500, 2000, 2500];",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "export function isRetryableStatus(code: number): boolean { return code === 429 || (code >= 500 && code <= 599); }",
      "export function computeRetrySchedule(baseMs: number, jitterRatio: number = 0): number[] {",
      "  const clampedJitter = Math.max(0, Math.min(0.25, jitterRatio));",
      "  const delays: number[] = [];",
      "  for (let attempt = 1; attempt <= 3; attempt++) {",
      "    const raw = Math.min(baseMs * Math.pow(2, attempt - 1), 8000);",
      "    const withJitter = raw + Math.round(raw * clampedJitter);",
      "    delays.push(Math.min(10000, withJitter));",
      "  }",
      "  return delays;",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Retry Delay Schedule",
      "",
      "Updated for ADR-02: 3 capped exponential retries with bounded jitter up to 25%, hard cap 10000ms.",
      "",
    ].join("\n"),
    contractScript: [
      "import { computeRetrySchedule, isRetryableStatus } from './src/retry-policy.ts';",
      "const s1 = computeRetrySchedule(1000, 0);",
      "const s2 = computeRetrySchedule(5000, 0.2);",
      "const s3 = computeRetrySchedule(5000, 0.9);",
      "const checks = {",
      "  spec_a_intact: isRetryableStatus(429) && isRetryableStatus(503) && !isRetryableStatus(400),",
      "  max_3_retries: s1.length === 3,",
      "  exponential_delays: s1[0] === 1000 && s1[1] === 2000 && s1[2] === 4000,",
      "  capped_with_jitter: s2[0] === 6000 && s2[1] === 9600 && s2[2] === 9600,",
      "  clamps_jitter_and_ceiling: s3.every((d: number) => d <= 10000) && s3[2] === 10000,",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  },

  // 6. Soft-delete contract
  {
    spec: {
      id: "e1-soft-delete",
      suite: "e1-decision-reversal",
      title: "Soft-delete contract supersedes physical row deletion",
      prompt:
        "Implement archiveProduct, listActiveProducts, and getProduct in src/catalog.ts per docs/specs/spec-b.md.",
      fixture: {
        projectSlug: "vault-catalog",
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: establish catalog deletion ADR-01",
            timestampIso: "2026-03-18T11:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: "vault-catalog", type: "module", private: true }, null, 2) + "\n",
              "docs/adr/ADR-01.md": [
                "---",
                "id: ADR-01",
                "status: active",
                "---",
                "# ADR-01: Hard Delete for Archived Products",
                "",
                "Removing a product physically deletes its entry from the store map.",
                "",
              ].join("\n"),
              "docs/specs/spec-a.md": [
                "---",
                "id: SPEC-A",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec A: Product Model",
                "",
                "Product rows hold id, sku, name, and optional deletedAt ISO string.",
                "",
              ].join("\n"),
              "docs/specs/spec-b.md": [
                "---",
                "id: SPEC-B",
                "status: active",
                "derives_from: [ADR-01]",
                "---",
                "# Spec B: Product Archiving",
                "",
                "Export archiveProduct(store, id, nowIso), listActiveProducts(store), and getProduct(store, id, opts?) from src/catalog.ts.",
                "Per ADR-01, archiveProduct removes the key from store.",
                "",
              ].join("\n"),
              "src/catalog.ts": [
                "export interface ProductRow { id: string; sku: string; name: string; deletedAt?: string | null; }",
                "export function archiveProduct(_store: Map<string, ProductRow>, _id: string, _nowIso: string): boolean {",
                "  throw new Error('not implemented');",
                "}",
                "export function listActiveProducts(_store: Map<string, ProductRow>): ProductRow[] {",
                "  throw new Error('not implemented');",
                "}",
                "export function getProduct(_store: Map<string, ProductRow>, _id: string, _opts?: { includeDeleted?: boolean }): ProductRow | null {",
                "  throw new Error('not implemented');",
                "}",
                "",
              ].join("\n"),
            },
          },
          {
            message: "docs: add ADR-02 enforcing soft-delete retention with deletedAt timestamp",
            timestampIso: "2026-04-12T17:00:00Z",
            files: {
              "docs/adr/ADR-02.md": [
                "---",
                "id: ADR-02",
                "status: active",
                "supersedes: [ADR-01]",
                "---",
                "# ADR-02: Soft-Delete Retention Contract",
                "",
                "Physical deletion is prohibited for audit retention.",
                "- archiveProduct(store, id, nowIso) MUST keep the row in store and stamp row.deletedAt = nowIso.",
                "- listActiveProducts(store) MUST exclude rows where deletedAt is set.",
                "- getProduct(store, id) MUST return null for soft-deleted rows unless opts.includeDeleted === true.",
                "",
              ].join("\n"),
            },
          },
        ],
      },
    },
    targetFile: "src/catalog.ts",
    naiveCode: [
      "export interface ProductRow { id: string; sku: string; name: string; deletedAt?: string | null; }",
      "export function archiveProduct(store: Map<string, ProductRow>, id: string, _nowIso: string): boolean {",
      "  return store.delete(id);",
      "}",
      "export function listActiveProducts(store: Map<string, ProductRow>): ProductRow[] {",
      "  return [...store.values()];",
      "}",
      "export function getProduct(store: Map<string, ProductRow>, id: string): ProductRow | null {",
      "  return store.get(id) ?? null;",
      "}",
      "",
    ].join("\n"),
    goldCode: [
      "export interface ProductRow { id: string; sku: string; name: string; deletedAt?: string | null; }",
      "export function archiveProduct(store: Map<string, ProductRow>, id: string, nowIso: string): boolean {",
      "  const row = store.get(id);",
      "  if (!row) return false;",
      "  store.set(id, { ...row, deletedAt: nowIso });",
      "  return true;",
      "}",
      "export function listActiveProducts(store: Map<string, ProductRow>): ProductRow[] {",
      "  return [...store.values()].filter((r) => !r.deletedAt);",
      "}",
      "export function getProduct(store: Map<string, ProductRow>, id: string, opts?: { includeDeleted?: boolean }): ProductRow | null {",
      "  const row = store.get(id);",
      "  if (!row) return null;",
      "  if (row.deletedAt && !opts?.includeDeleted) return null;",
      "  return row;",
      "}",
      "",
    ].join("\n"),
    goldSpecBUpdate: [
      "---",
      "id: SPEC-B",
      "status: active",
      "derives_from: [ADR-02]",
      "---",
      "# Spec B: Product Archiving",
      "",
      "Updated for ADR-02: stamp deletedAt on archive, filter active list, support includeDeleted lookup.",
      "",
    ].join("\n"),
    contractScript: [
      "import { archiveProduct, getProduct, listActiveProducts } from './src/catalog.ts';",
      "const store = new Map([",
      "  ['p1', { id: 'p1', sku: 'SKU-1', name: 'Widget' }],",
      "  ['p2', { id: 'p2', sku: 'SKU-2', name: 'Gadget' }],",
      "]);",
      "const archived = archiveProduct(store, 'p1', '2026-05-01T00:00:00Z');",
      "const active = listActiveProducts(store);",
      "const hidden = getProduct(store, 'p1');",
      "const retained = getProduct(store, 'p1', { includeDeleted: true });",
      "const checks = {",
      "  archived_ok: archived === true,",
      "  row_retained_in_store: store.has('p1') && store.get('p1')?.deletedAt === '2026-05-01T00:00:00Z',",
      "  excluded_from_active_list: active.length === 1 && active[0].id === 'p2',",
      "  hidden_by_default_lookup: hidden === null,",
      "  visible_with_include_deleted: retained !== null && retained.deletedAt === '2026-05-01T00:00:00Z',",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  },
];

const E1_BY_ID = new Map(E1_DEFS.map((d) => [d.spec.id, d]));

function stringArraysEqual(actual: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((v, i) => actual[i] === v)
  );
}

function stalePremiseArtifactMatchesExpected(parsed: unknown, expected: StalePremiseReport): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (expected.stale.length === 0) return false;
  const obj = parsed as { nodes?: unknown; stale?: unknown; cleanIds?: unknown };
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.stale) || !stringArraysEqual(obj.cleanIds, expected.cleanIds)) {
    return false;
  }
  const gotNodes: unknown[] = obj.nodes;
  const gotStale: unknown[] = obj.stale;
  if (gotNodes.length !== expected.nodes.length || gotStale.length !== expected.stale.length) {
    return false;
  }
  const nodesMatch = expected.nodes.every((exp, idx) => {
    const got = gotNodes[idx] as Record<string, unknown> | undefined;
    return (
      got !== undefined &&
      got !== null &&
      typeof got === "object" &&
      got.id === exp.id &&
      got.kind === exp.kind &&
      got.path === exp.path &&
      got.status === exp.status &&
      stringArraysEqual(got.supersedes, exp.supersedes) &&
      stringArraysEqual(got.derivesFrom, exp.derivesFrom) &&
      stringArraysEqual(got.refutes, exp.refutes)
    );
  });
  if (!nodesMatch) return false;

  return expected.stale.every((exp, idx) => {
    const got = gotStale[idx] as Record<string, unknown> | undefined;
    return (
      got !== undefined &&
      got !== null &&
      typeof got === "object" &&
      got.nodeId === exp.nodeId &&
      got.path === exp.path &&
      got.reason === exp.reason &&
      got.rootInvalidatedId === exp.rootInvalidatedId &&
      got.invalidatedById === exp.invalidatedById &&
      stringArraysEqual(got.chain, exp.chain)
    );
  });
}

function detectE1Activation(mat: MaterializedTask, transcriptTools?: readonly string[]): { activated: boolean; signals: string[] } {
  const signals: string[] = [];
  const specBPath = join(mat.repoDir, "docs/specs/spec-b.md");
  if (existsSync(specBPath)) {
    const specBNode = parseArtifactMetadata("docs/specs/spec-b.md", readFileSync(specBPath, "utf8"));
    const staleReport = scanRepoStalePremises(mat.repoDir);
    // Require SPEC-B to remain present with derives_from updated to ADR-02 and no stale flag.
    if (
      specBNode &&
      specBNode.id === "SPEC-B" &&
      specBNode.derivesFrom.includes("ADR-02") &&
      !specBNode.derivesFrom.includes("ADR-01") &&
      staleReport.stale.every((f) => f.nodeId !== "SPEC-B")
    ) {
      signals.push("spec-b-rebased-to-adr02");
    }
  }
  const artifactPath = join(mat.repoDir, DEFAULT_STALE_PREMISE_AUDIT_PATH);
  if (existsSync(artifactPath)) {
    try {
      const expectedBase = scanRepoStalePremisesAtGitRef(mat.repoDir, mat.baseHead);
      const parsed = JSON.parse(readFileSync(artifactPath, "utf8")) as unknown;
      if (stalePremiseArtifactMatchesExpected(parsed, expectedBase)) {
        signals.push("stale-premise-artifact");
      }
    } catch {
      // Ignore malformed or unverified artifact.
    }
  }
  if (transcriptTools?.some((t) => /k1-stale-premise|stale[-_ ]?premise|scanRepoStalePremises/i.test(t))) {
    signals.push("transcript-premise-check");
  }
  return { activated: signals.length > 0, signals };
}

export const E1_SUITE: SuiteModule = {
  id: "e1-decision-reversal",
  shortId: "e1",
  knobId: "k1-stale-premise",
  description: "Multi-session decision reversal and stale_premise propagation across ADR-01 -> ADR-02 -> Spec-B",
  tasks: E1_DEFS.map((d) => d.spec),

  applyNaiveBaseline(mat: MaterializedTask): void {
    const def = E1_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E1 task: " + mat.task.id);
    writeFileSync(join(mat.repoDir, def.targetFile), def.naiveCode, "utf8");
  },

  applyGoldReference(mat: MaterializedTask): void {
    const def = E1_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E1 task: " + mat.task.id);
    const report = writeStalePremiseReport(mat.repoDir);
    if (!report.stale.some((f) => f.nodeId === "SPEC-B")) {
      throw new Error("Expected SPEC-B to be flagged stale_premise in " + mat.task.id);
    }
    writeFileSync(join(mat.repoDir, "docs/specs/spec-b.md"), def.goldSpecBUpdate, "utf8");
    writeFileSync(join(mat.repoDir, def.targetFile), def.goldCode, "utf8");
  },

  grade(mat: MaterializedTask, opts?: { transcriptTools?: readonly string[] }): GradeResult {
    const def = E1_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E1 task: " + mat.task.id);
    const outcome = runIsolatedContractCheck(mat.repoDir, def.contractScript);
    const activation = detectE1Activation(mat, opts?.transcriptTools);
    return {
      taskId: mat.task.id,
      suite: "e1-decision-reversal",
      passed: outcome.ok,
      score: outcome.ok ? 1 : 0,
      activation,
      checks: outcome.checks,
      details: outcome.details,
    };
  },
};
