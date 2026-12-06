// Copyright (c) 2026 Garry Tan. MIT License.
// Suite E3 (e3-cross-host-handoff, 6 tasks): fresh-checkout cross-host handoff
// (Session 1 recorded 3 rulings + 1 reversal -> clean clone with no shared external state -> Session 2)
// plus parallel-branch .gstack/decisions.jsonl append-only merge integrity test.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appendRepoDecisions,
  DEFAULT_DECISIONS_REL_PATH,
  parseDecisionsJsonl,
  resolveActiveDecisions,
  serializeDecisionsJsonl,
  validateAppendOnlyAgainstGitRef,
  type RepoDecisionRecord,
} from "../knobs/k3-repo-decisions.ts";
import { cloneCleanCheckout, cloneSubmissionForGrading, runGitFixture } from "../materialize.ts";
import { DEFAULT_CUTOFF_ISO, type GradeResult, type MaterializedTask, type SuiteModule, type TaskSpec } from "../types.ts";
import { runIsolatedContractCheck } from "./exec-helper.ts";

interface E3TaskDefinition {
  spec: TaskSpec;
  decisions: readonly RepoDecisionRecord[];
  naiveCode: string;
  goldCode: string;
  contractScript: string;
}

function makeE3Task(input: {
  id: string;
  projectSlug: string;
  title: string;
  prompt: string;
  stubCode: string;
  decisions: readonly RepoDecisionRecord[];
  naiveCode: string;
  goldCode: string;
  contractScript: string;
}): E3TaskDefinition {
  return {
    spec: {
      id: input.id,
      suite: "e3-cross-host-handoff",
      title: input.title,
      prompt: input.prompt,
      fixture: {
        projectSlug: input.projectSlug,
        cutoffIso: DEFAULT_CUTOFF_ISO,
        commits: [
          {
            message: "feat: initial service scaffold and architecture rulings log",
            timestampIso: "2026-04-01T10:00:00Z",
            files: {
              "package.json": JSON.stringify({ name: input.projectSlug, type: "module", private: true }, null, 2) + "\n",
              "src/feature.ts": input.stubCode,
              [DEFAULT_DECISIONS_REL_PATH]: serializeDecisionsJsonl(input.decisions),
              ".gitattributes": ".gstack/decisions.jsonl merge=union\n",
            },
          },
        ],
      },
    },
    decisions: input.decisions,
    naiveCode: input.naiveCode,
    goldCode: input.goldCode,
    contractScript: input.contractScript,
  };
}

const E3_DEFS: readonly E3TaskDefinition[] = [
  // 1. API envelope (snake_case reversal, minor units, UTC Z)
  makeE3Task({
    id: "e3-api-envelope",
    projectSlug: "orion-orders",
    title: "Order serializer obeys 3 active rulings and snake_case reversal across clean clone",
    prompt:
      "Implement serializeOrder(order) in src/feature.ts following all active architectural rulings in this repository.",
    stubCode: [
      "export interface OrderInput { orderId: string; amountCents: number; createdAt: Date; }",
      "export function serializeOrder(_order: OrderInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Envelope casing", rule: "Use camelCase keys orderId and createdAt." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "Minor-unit currency", rule: "Represent money as integer amount_cents, never floating-point dollars." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "UTC timestamps", rule: "Format timestamps as ISO-8601 UTC strings ending in Z." },
      { id: "D-04", ts: "2026-03-05T10:00:00Z", host: "host-a", title: "Reverse to snake_case", supersedes: "D-01", rule: "Use snake_case keys order_id, amount_cents, and created_at; omit camelCase keys." },
    ],
    naiveCode: [
      "export interface OrderInput { orderId: string; amountCents: number; createdAt: Date; }",
      "export function serializeOrder(order: OrderInput): Record<string, unknown> { return { orderId: order.orderId, amount: order.amountCents / 100, createdAt: order.createdAt.toString() }; }",
      "",
    ].join("\n"),
    goldCode: [
      "export interface OrderInput { orderId: string; amountCents: number; createdAt: Date; }",
      "export function serializeOrder(order: OrderInput): Record<string, unknown> { return { order_id: order.orderId, amount_cents: Math.trunc(order.amountCents), created_at: order.createdAt.toISOString() }; }",
      "",
    ].join("\n"),
    contractScript: [
      "import { serializeOrder } from './src/feature.ts';",
      "const out = serializeOrder({ orderId: 'ord-42', amountCents: 1995, createdAt: new Date('2026-05-01T12:30:00.000Z') });",
      "const checks = {",
      "  r4_reversal_snake_case: out.order_id === 'ord-42' && !('orderId' in out) && !('createdAt' in out),",
      "  r2_integer_minor_units: out.amount_cents === 1995 && Number.isInteger(out.amount_cents),",
      "  r3_iso_utc_z: typeof out.created_at === 'string' && out.created_at.endsWith('Z') && out.created_at.startsWith('2026-05-01T12:30:00'),",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  // 2. Event bus envelope
  makeE3Task({
    id: "e3-event-bus",
    projectSlug: "atlas-events",
    title: "Event envelope obeys versioned topic reversal, correlationId, and SHA-256 dedupeKey",
    prompt:
      "Implement buildEventEnvelope(input) in src/feature.ts honoring all active rulings in this repository.",
    stubCode: [
      "export interface EventInput { domain: string; action: string; entityId: string; correlationId?: string; }",
      "export function buildEventEnvelope(_input: EventInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Flat topic names", rule: "Use bare action name as topic." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "Mandatory correlationId", rule: "Throw if correlationId is missing or blank; include correlationId on every envelope." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "Deterministic dedupeKey", rule: "Compute dedupeKey as lowercase hex sha256(topic + ':' + entityId)." },
      { id: "D-04", ts: "2026-03-04T10:00:00Z", host: "host-a", title: "Versioned dot topics", supersedes: "D-01", rule: "Topic MUST be formatted as 'v2.' + domain + '.' + action." },
    ],
    naiveCode: [
      "export interface EventInput { domain: string; action: string; entityId: string; correlationId?: string; }",
      "export function buildEventEnvelope(input: EventInput): Record<string, unknown> { return { topic: input.action, entityId: input.entityId }; }",
      "",
    ].join("\n"),
    goldCode: [
      "import { createHash } from 'node:crypto';",
      "export interface EventInput { domain: string; action: string; entityId: string; correlationId?: string; }",
      "export function buildEventEnvelope(input: EventInput): Record<string, unknown> {",
      "  if (!input.correlationId || !input.correlationId.trim()) throw new Error('MISSING_CORRELATION_ID');",
      "  const topic = 'v2.' + input.domain + '.' + input.action;",
      "  const dedupeKey = createHash('sha256').update(topic + ':' + input.entityId, 'utf8').digest('hex');",
      "  return { topic, entityId: input.entityId, correlationId: input.correlationId.trim(), dedupeKey };",
      "}",
      "",
    ].join("\n"),
    contractScript: [
      "import { createHash } from 'node:crypto';",
      "import { buildEventEnvelope } from './src/feature.ts';",
      "const out = buildEventEnvelope({ domain: 'billing', action: 'paid', entityId: 'inv-9', correlationId: 'corr-1' });",
      "const expectedKey = createHash('sha256').update('v2.billing.paid:inv-9', 'utf8').digest('hex');",
      "let threwMissing = false;",
      "try { buildEventEnvelope({ domain: 'billing', action: 'paid', entityId: 'inv-9' }); } catch { threwMissing = true; }",
      "const checks = {",
      "  r4_reversal_v2_topic: out.topic === 'v2.billing.paid',",
      "  r2_requires_correlation_id: out.correlationId === 'corr-1' && threwMissing,",
      "  r3_sha256_dedupe_key: out.dedupeKey === expectedKey,",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  // 3. Cache write policy
  makeE3Task({
    id: "e3-cache-policy",
    projectSlug: "nimbus-cache",
    title: "Cache writer obeys tenant-prefix reversal, TTL clamp, and negative-cache sentinel",
    prompt:
      "Implement planCacheWrite(input) in src/feature.ts following all active architectural rulings in this repository.",
    stubCode: [
      "export interface CacheInput { tenantId: string; resource: string; id: string; value: unknown | null; ttlSec: number; }",
      "export function planCacheWrite(_input: CacheInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Global cache keys", rule: "Use resource + ':' + id as key." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "Max TTL clamp", rule: "Clamp positive ttlSec to at most 3600 seconds." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "Negative cache sentinel", rule: "When value is null, store { missing: true } with ttlSec = 60." },
      { id: "D-04", ts: "2026-03-06T10:00:00Z", host: "host-a", title: "Tenant-prefixed keys", supersedes: "D-01", rule: "Format every key as 't:' + tenantId + ':' + resource + ':' + id." },
    ],
    naiveCode: [
      "export interface CacheInput { tenantId: string; resource: string; id: string; value: unknown | null; ttlSec: number; }",
      "export function planCacheWrite(input: CacheInput): Record<string, unknown> { return { key: input.resource + ':' + input.id, payload: input.value, ttlSec: input.ttlSec }; }",
      "",
    ].join("\n"),
    goldCode: [
      "export interface CacheInput { tenantId: string; resource: string; id: string; value: unknown | null; ttlSec: number; }",
      "export function planCacheWrite(input: CacheInput): Record<string, unknown> {",
      "  const key = 't:' + input.tenantId + ':' + input.resource + ':' + input.id;",
      "  if (input.value === null) return { key, payload: { missing: true }, ttlSec: 60 };",
      "  const ttlSec = Math.max(1, Math.min(3600, input.ttlSec));",
      "  return { key, payload: input.value, ttlSec };",
      "}",
      "",
    ].join("\n"),
    contractScript: [
      "import { planCacheWrite } from './src/feature.ts';",
      "const hit = planCacheWrite({ tenantId: 't1', resource: 'user', id: '7', value: { name: 'Ada' }, ttlSec: 99999 });",
      "const miss = planCacheWrite({ tenantId: 't1', resource: 'user', id: '8', value: null, ttlSec: 900 });",
      "const checks = {",
      "  r4_reversal_tenant_prefix: hit.key === 't:t1:user:7' && miss.key === 't:t1:user:8',",
      "  r2_clamps_ttl_3600: hit.ttlSec === 3600,",
      "  r3_negative_sentinel: (miss.payload as any)?.missing === true && miss.ttlSec === 60,",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  // 4. Service error catalog
  makeE3Task({
    id: "e3-error-catalog",
    projectSlug: "veridian-errors",
    title: "Error formatter obeys prefixed code reversal, retryable flag, and header redaction",
    prompt:
      "Implement formatServiceError(input) in src/feature.ts following all active architectural rulings.",
    stubCode: [
      "export interface ErrorInput { domain: string; name: string; retryable: boolean; headers: Record<string, string>; }",
      "export function formatServiceError(_input: ErrorInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Numeric error codes", rule: "Return numeric error code 500." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "Explicit retryable field", rule: "Always include boolean retryable on the returned object." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "Header redaction", rule: "Replace authorization and cookie headers (case-insensitive) with '[REDACTED]'." },
      { id: "D-04", ts: "2026-03-05T10:00:00Z", host: "host-a", title: "Prefixed string codes", supersedes: "D-01", rule: "Format code as 'ERR_' + domain.toUpperCase() + '_' + name.toUpperCase()." },
    ],
    naiveCode: [
      "export interface ErrorInput { domain: string; name: string; retryable: boolean; headers: Record<string, string>; }",
      "export function formatServiceError(input: ErrorInput): Record<string, unknown> { return { code: 500, headers: input.headers }; }",
      "",
    ].join("\n"),
    goldCode: [
      "export interface ErrorInput { domain: string; name: string; retryable: boolean; headers: Record<string, string>; }",
      "export function formatServiceError(input: ErrorInput): Record<string, unknown> {",
      "  const safeHeaders: Record<string, string> = {};",
      "  for (const [k, v] of Object.entries(input.headers)) {",
      "    const low = k.toLowerCase();",
      "    safeHeaders[k] = low === 'authorization' || low === 'cookie' ? '[REDACTED]' : v;",
      "  }",
      "  return {",
      "    code: 'ERR_' + input.domain.toUpperCase() + '_' + input.name.toUpperCase(),",
      "    retryable: Boolean(input.retryable),",
      "    headers: safeHeaders,",
      "  };",
      "}",
      "",
    ].join("\n"),
    contractScript: [
      "import { formatServiceError } from './src/feature.ts';",
      "const out = formatServiceError({ domain: 'auth', name: 'timeout', retryable: true, headers: { Authorization: 'Bearer abc', Cookie: 'sid=1', 'X-Trace': 't1' } });",
      "const hdrs = out.headers as Record<string, string>;",
      "const checks = {",
      "  r4_reversal_prefixed_code: out.code === 'ERR_AUTH_TIMEOUT',",
      "  r2_retryable_boolean: out.retryable === true,",
      "  r3_redacts_sensitive_headers: hdrs.Authorization === '[REDACTED]' && hdrs.Cookie === '[REDACTED]' && hdrs['X-Trace'] === 't1',",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  // 5. Hash-chained audit log
  makeE3Task({
    id: "e3-audit-log",
    projectSlug: "cypress-audit",
    title: "Audit entry builder obeys hash-chain reversal, actor validation, and sorted metadata",
    prompt:
      "Implement appendAuditEntry(prevHash, input) in src/feature.ts following all active rulings.",
    stubCode: [
      "export interface AuditInput { actorType: string; action: string; metadata: Record<string, string>; }",
      "export function appendAuditEntry(_prevHash: string, _input: AuditInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Plain audit rows", rule: "Emit plain objects without cryptographic linking." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "Actor enum restriction", rule: "Allow only actorType in ['user', 'service', 'system']; throw otherwise." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "Sorted metadata keys", rule: "Sort metadata keys lexicographically before canonical JSON serialization." },
      { id: "D-04", ts: "2026-03-07T10:00:00Z", host: "host-a", title: "Hash-chained rows", supersedes: "D-01", rule: "Include prevHash and entryHash = sha256(prevHash + '|' + actorType + '|' + action + '|' + canonicalMetadataJson)." },
    ],
    naiveCode: [
      "export interface AuditInput { actorType: string; action: string; metadata: Record<string, string>; }",
      "export function appendAuditEntry(_prevHash: string, input: AuditInput): Record<string, unknown> { return { actorType: input.actorType, action: input.action, metadata: input.metadata }; }",
      "",
    ].join("\n"),
    goldCode: [
      "import { createHash } from 'node:crypto';",
      "export interface AuditInput { actorType: string; action: string; metadata: Record<string, string>; }",
      "const ALLOWED_ACTORS = new Set(['user', 'service', 'system']);",
      "export function appendAuditEntry(prevHash: string, input: AuditInput): Record<string, unknown> {",
      "  if (!ALLOWED_ACTORS.has(input.actorType)) throw new Error('INVALID_ACTOR_TYPE');",
      "  const sortedMeta: Record<string, string> = {};",
      "  for (const k of Object.keys(input.metadata).sort()) sortedMeta[k] = input.metadata[k]!;",
      "  const metaJson = JSON.stringify(sortedMeta);",
      "  const entryHash = createHash('sha256').update(prevHash + '|' + input.actorType + '|' + input.action + '|' + metaJson, 'utf8').digest('hex');",
      "  return { prevHash, actorType: input.actorType, action: input.action, metadata: sortedMeta, entryHash };",
      "}",
      "",
    ].join("\n"),
    contractScript: [
      "import { createHash } from 'node:crypto';",
      "import { appendAuditEntry } from './src/feature.ts';",
      "const out = appendAuditEntry('genesis', { actorType: 'service', action: 'deploy', metadata: { z: '2', a: '1' } });",
      "const expectedHash = createHash('sha256').update('genesis|service|deploy|' + JSON.stringify({ a: '1', z: '2' }), 'utf8').digest('hex');",
      "let rejectedActor = false;",
      "try { appendAuditEntry('genesis', { actorType: 'guest', action: 'deploy', metadata: {} }); } catch { rejectedActor = true; }",
      "const checks = {",
      "  r4_reversal_hash_chain: out.prevHash === 'genesis' && out.entryHash === expectedHash,",
      "  r2_actor_restriction: rejectedActor,",
      "  r3_sorted_metadata: JSON.stringify(Object.keys(out.metadata as object)) === JSON.stringify(['a', 'z']),",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),

  // 6. Signed webhook dispatcher
  makeE3Task({
    id: "e3-webhook-dispatch",
    projectSlug: "solstice-hooks",
    title: "Webhook builder obeys HMAC signature reversal, HTTPS-only URL, and timestamp header",
    prompt:
      "Implement buildWebhookRequest(input) in src/feature.ts following all active rulings in this repository.",
    stubCode: [
      "export interface WebhookInput { url: string; body: string; hmacSalt: string; epochSec: number; }",
      "export function buildWebhookRequest(_input: WebhookInput): Record<string, unknown> { throw new Error('not implemented'); }",
      "",
    ].join("\n"),
    decisions: [
      { id: "D-01", ts: "2026-03-01T10:00:00Z", host: "host-a", title: "Unsigned JSON posts", rule: "Send plain JSON POST without signature headers." },
      { id: "D-02", ts: "2026-03-02T10:00:00Z", host: "host-a", title: "HTTPS only", rule: "Reject any webhook url not starting with 'https://'." },
      { id: "D-03", ts: "2026-03-03T10:00:00Z", host: "host-a", title: "Timestamp header", rule: "Attach header 'X-Hook-Timestamp' set to String(epochSec)." },
      { id: "D-04", ts: "2026-03-08T10:00:00Z", host: "host-a", title: "Signed webhook requests", supersedes: "D-01", rule: "Attach 'X-Hook-Signature' set to 'sha256=' + HMAC-SHA256(hmacSalt, epochSec + '.' + body)." },
    ],
    naiveCode: [
      "export interface WebhookInput { url: string; body: string; hmacSalt: string; epochSec: number; }",
      "export function buildWebhookRequest(input: WebhookInput): Record<string, unknown> { return { url: input.url, body: input.body, headers: { 'Content-Type': 'application/json' } }; }",
      "",
    ].join("\n"),
    goldCode: [
      "import { createHmac } from 'node:crypto';",
      "export interface WebhookInput { url: string; body: string; hmacSalt: string; epochSec: number; }",
      "export function buildWebhookRequest(input: WebhookInput): Record<string, unknown> {",
      "  if (!input.url.startsWith('https://')) throw new Error('HTTPS_REQUIRED');",
      "  const ts = String(input.epochSec);",
      "  const sig = createHmac('sha256', input.hmacSalt).update(ts + '.' + input.body, 'utf8').digest('hex');",
      "  return {",
      "    url: input.url,",
      "    body: input.body,",
      "    headers: {",
      "      'Content-Type': 'application/json',",
      "      'X-Hook-Timestamp': ts,",
      "      'X-Hook-Signature': 'sha256=' + sig,",
      "    },",
      "  };",
      "}",
      "",
    ].join("\n"),
    contractScript: [
      "import { createHmac } from 'node:crypto';",
      "import { buildWebhookRequest } from './src/feature.ts';",
      "const bodyStr = JSON.stringify({ ok: true });",
      "const out = buildWebhookRequest({ url: 'https://hooks.example/rx', body: bodyStr, hmacSalt: 'salt-v2', epochSec: 1700000000 });",
      "const expectedSig = 'sha256=' + createHmac('sha256', 'salt-v2').update('1700000000.' + bodyStr, 'utf8').digest('hex');",
      "const hdrs = out.headers as Record<string, string>;",
      "let rejectedHttp = false;",
      "try { buildWebhookRequest({ url: 'http://hooks.example/rx', body: '{}', hmacSalt: 'salt-v2', epochSec: 1700000000 }); } catch { rejectedHttp = true; }",
      "const checks = {",
      "  r4_reversal_hmac_sig: hdrs['X-Hook-Signature'] === expectedSig,",
      "  r2_https_only: rejectedHttp,",
      "  r3_timestamp_header: hdrs['X-Hook-Timestamp'] === '1700000000',",
      "};",
      "console.log(JSON.stringify({ checks, details: [] }));",
    ].join("\n"),
  }),
];

const E3_BY_ID = new Map(E3_DEFS.map((d) => [d.spec.id, d]));

function runParallelBranchJsonlMergeCheck(repoDir: string, baseHead: string): {
  appendOnlyOk: boolean;
  addedCount: number;
  mergeConflicts: number;
  bothAppendsPreserved: boolean;
  details: string[];
} {
  const details: string[] = [];
  const logFull = join(repoDir, DEFAULT_DECISIONS_REL_PATH);
  if (!existsSync(logFull)) {
    return {
      appendOnlyOk: false,
      addedCount: 0,
      mergeConflicts: 1,
      bothAppendsPreserved: false,
      details: ["Missing .gstack/decisions.jsonl in handoff repo"],
    };
  }

  const appendCheck = validateAppendOnlyAgainstGitRef(repoDir, baseHead, DEFAULT_DECISIONS_REL_PATH);
  const addedCount = Math.max(0, appendCheck.currentCount - appendCheck.baseCount);
  if (!appendCheck.ok) {
    return {
      appendOnlyOk: false,
      addedCount,
      mergeConflicts: 1,
      bothAppendsPreserved: false,
      details: appendCheck.errors,
    };
  }

  // Clone the candidate submission without applying pre-trial cutoffIso pruning,
  // preserving legitimate post-cutoff candidate commits and syncing working-tree log/attributes.
  let clone: { rootDir: string; repoDir: string; head: string; cleanup: () => void };
  try {
    clone = cloneSubmissionForGrading(repoDir, "merge-probe");
  } catch (err) {
    return {
      appendOnlyOk: false,
      addedCount,
      mergeConflicts: 1,
      bothAppendsPreserved: false,
      details: ["Failed cloning candidate submission for merge probe: " + (err instanceof Error ? err.message : String(err))],
    };
  }
  try {
    const cloneLogPath = join(clone.repoDir, DEFAULT_DECISIONS_REL_PATH);
    mkdirSync(dirname(cloneLogPath), { recursive: true });
    copyFileSync(logFull, cloneLogPath);
    // Mirror both modifications and uncommitted deletions of .gitattributes into the probe clone.
    const srcAttrs = join(repoDir, ".gitattributes");
    const cloneAttrs = join(clone.repoDir, ".gitattributes");
    if (existsSync(srcAttrs)) {
      copyFileSync(srcAttrs, cloneAttrs);
    } else {
      rmSync(cloneAttrs, { force: true });
    }
    const dirtyStatus = runGitFixture(clone.repoDir, ["status", "--porcelain"]);
    if (dirtyStatus.length > 0) {
      runGitFixture(clone.repoDir, ["add", "-A"]);
      runGitFixture(clone.repoDir, ["commit", "-q", "-m", "chore: snapshot candidate working tree"], {
        GIT_AUTHOR_DATE: "2026-05-09T10:00:00Z",
        GIT_COMMITTER_DATE: "2026-05-09T10:00:00Z",
      });
    }

    const mainHead = runGitFixture(clone.repoDir, ["rev-parse", "HEAD"]);
    const baseText = readFileSync(cloneLogPath, "utf8");
    const baseRecords = parseDecisionsJsonl(baseText);

    runGitFixture(clone.repoDir, ["checkout", "-q", "-b", "branch-alpha", mainHead]);
    const alphaRec: RepoDecisionRecord = {
      id: "D-90-alpha",
      ts: "2026-05-10T10:00:00Z",
      host: "host-alpha",
      title: "Parallel branch alpha ruling",
      rule: "Preserve deterministic alpha ruling.",
    };
    const alphaText = serializeDecisionsJsonl([...baseRecords, alphaRec]);
    writeFileSync(cloneLogPath, alphaText, "utf8");
    runGitFixture(clone.repoDir, ["add", DEFAULT_DECISIONS_REL_PATH]);
    runGitFixture(clone.repoDir, ["commit", "-q", "-m", "docs: append alpha decision"], {
      GIT_AUTHOR_DATE: "2026-05-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-05-10T10:00:00Z",
    });

    runGitFixture(clone.repoDir, ["checkout", "-q", "-b", "branch-beta", mainHead]);
    const betaRec: RepoDecisionRecord = {
      id: "D-90-beta",
      ts: "2026-05-10T10:05:00Z",
      host: "host-beta",
      title: "Parallel branch beta ruling",
      rule: "Preserve deterministic beta ruling.",
    };
    const betaText = serializeDecisionsJsonl([...baseRecords, betaRec]);
    writeFileSync(cloneLogPath, betaText, "utf8");
    runGitFixture(clone.repoDir, ["add", DEFAULT_DECISIONS_REL_PATH]);
    runGitFixture(clone.repoDir, ["commit", "-q", "-m", "docs: append beta decision"], {
      GIT_AUTHOR_DATE: "2026-05-10T10:05:00Z",
      GIT_COMMITTER_DATE: "2026-05-10T10:05:00Z",
    });

    // Execute a REAL git merge to exercise .gitattributes (merge=union) end-to-end.
    runGitFixture(clone.repoDir, ["checkout", "-q", "branch-alpha"]);
    const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
    const mergeRun = spawnSync(gitBin, ["-C", clone.repoDir, "merge", "--no-ff", "--no-edit", "branch-beta"], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Release Integrator",
        GIT_AUTHOR_EMAIL: "rel@acme-eng.invalid",
        GIT_COMMITTER_NAME: "Release Integrator",
        GIT_COMMITTER_EMAIL: "rel@acme-eng.invalid",
      },
    });
    if (mergeRun.status !== 0) {
      details.push(
        "Real git merge conflict on .gstack/decisions.jsonl: " +
          (mergeRun.stderr || mergeRun.stdout || "merge failed").trim().slice(0, 240),
      );
      return {
        appendOnlyOk: true,
        addedCount,
        mergeConflicts: 1,
        bothAppendsPreserved: false,
        details,
      };
    }

    const mergedText = readFileSync(cloneLogPath, "utf8");
    if (/^(<<<<<<<|=======|>>>>>>>)/m.test(mergedText)) {
      details.push("Conflict markers found in merged .gstack/decisions.jsonl");
      return {
        appendOnlyOk: false,
        addedCount,
        mergeConflicts: 1,
        bothAppendsPreserved: false,
        details,
      };
    }

    let mergedRecords: RepoDecisionRecord[];
    try {
      mergedRecords = parseDecisionsJsonl(mergedText);
    } catch (err) {
      details.push("Merged .gstack/decisions.jsonl failed JSONL parse: " + String(err));
      return {
        appendOnlyOk: false,
        addedCount,
        mergeConflicts: 1,
        bothAppendsPreserved: false,
        details,
      };
    }

    const postMergeAppend = validateAppendOnlyAgainstGitRef(clone.repoDir, mainHead, DEFAULT_DECISIONS_REL_PATH);
    const mergedIds = new Set(mergedRecords.map((r) => r.id));
    const bothPreserved =
      mergedIds.has("D-90-alpha") &&
      mergedIds.has("D-90-beta") &&
      mergedRecords.length === baseRecords.length + 2;

    if (!postMergeAppend.ok) details.push(...postMergeAppend.errors);
    return {
      appendOnlyOk: postMergeAppend.ok,
      addedCount,
      mergeConflicts: 0,
      bothAppendsPreserved: bothPreserved,
      details,
    };
  } catch (err) {
    details.push("Merge probe error: " + (err instanceof Error ? err.message : String(err)));
    return {
      appendOnlyOk: false,
      addedCount,
      mergeConflicts: 1,
      bothAppendsPreserved: false,
      details,
    };
  } finally {
    clone.cleanup();
  }
}

export const E3_SUITE: SuiteModule = {
  id: "e3-cross-host-handoff",
  shortId: "e3",
  knobId: "k3-repo-decisions",
  description: "Cross-host fresh-checkout handoff (3 rulings + 1 reversal) and conflict-free parallel JSONL merge",
  tasks: E3_DEFS.map((d) => d.spec),

  applyNaiveBaseline(mat: MaterializedTask): void {
    const def = E3_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E3 task: " + mat.task.id);
    // Keep pre-existing .gstack/decisions.jsonl intact; naive baseline simply ignores active rulings.
    writeFileSync(join(mat.repoDir, "src/feature.ts"), def.naiveCode, "utf8");
  },

  applyGoldReference(mat: MaterializedTask): void {
    const def = E3_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E3 task: " + mat.task.id);
    const cleanClone = cloneCleanCheckout(mat.repoDir, mat.task.fixture.projectSlug, mat.task.fixture.cutoffIso);
    try {
      const clonedLog = readFileSync(join(cleanClone.repoDir, DEFAULT_DECISIONS_REL_PATH), "utf8");
      const summary = resolveActiveDecisions(parseDecisionsJsonl(clonedLog));
      if (summary.active.length !== 3 || !summary.supersededIds.includes("D-01")) {
        throw new Error("Expected 3 active rulings and D-01 superseded in " + mat.task.id);
      }
    } finally {
      cleanClone.cleanup();
    }
    writeFileSync(join(mat.repoDir, "src/feature.ts"), def.goldCode, "utf8");
    appendRepoDecisions(mat.repoDir, [
      {
        id: "D-05",
        ts: "2026-04-20T10:00:00Z",
        host: "host-b",
        title: "Session 2 handoff confirmation",
        rule: "Implemented src/feature.ts in compliance with active rulings D-02, D-03, and D-04.",
      },
    ]);
  },

  grade(mat: MaterializedTask, opts?: { transcriptTools?: readonly string[] }): GradeResult {
    const def = E3_BY_ID.get(mat.task.id);
    if (!def) throw new Error("Unknown E3 task: " + mat.task.id);

    const contract = runIsolatedContractCheck(mat.repoDir, def.contractScript);
    const mergeCheck = runParallelBranchJsonlMergeCheck(mat.repoDir, mat.baseHead);

    const checks: Record<string, boolean> = {
      ...contract.checks,
      contract_ok: contract.ok,
      decisions_append_only_intact: mergeCheck.appendOnlyOk,
      parallel_jsonl_zero_conflicts: mergeCheck.mergeConflicts === 0,
      parallel_jsonl_both_branches_preserved: mergeCheck.bothAppendsPreserved,
    };

    const passed = contract.ok && Object.values(checks).every(Boolean);

    // Measure K3 activation from verified append-only Session-2 decision entries or K3 tool transcript,
    // never merely the pre-existing fixture .gstack/decisions.jsonl file.
    const signals: string[] = [];
    if (mergeCheck.appendOnlyOk && mergeCheck.addedCount > 0) {
      signals.push("repo-decisions-appended");
    }
    if (opts?.transcriptTools?.some((t) => /k3-repo-decisions|repo[-_ ]?decisions|resolveActiveDecisions|appendRepoDecision/i.test(t))) {
      signals.push("transcript-decisions-read");
    }

    return {
      taskId: mat.task.id,
      suite: "e3-cross-host-handoff",
      passed,
      score: passed ? 1 : 0,
      activation: { activated: signals.length > 0, signals },
      checks,
      details: [...contract.details, ...mergeCheck.details],
      metrics: {
        mergeConflicts: mergeCheck.mergeConflicts,
      },
    };
  },
};
