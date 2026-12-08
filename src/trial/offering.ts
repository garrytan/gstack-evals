// Arm-scoped skill offering resolver and per-turn offering telemetry for trials.
// Trial containers run with --network none, so offering lookup never injects external credentials
// or general internet egress into the sandbox. Lookup runs either against an arm-scoped local
// skill index (mounted read-only into the sandbox or read evaluator-side) or through a restricted
// evaluator-side SkillResolver callback. Masked control arms fail closed if a treatment slug
// ever appears in their index or resolver output.
//
// Per-turn offering telemetry writes one JSONL record per turn, including turns where no hook
// fired. Session summary counters are derived strictly from that JSONL (never from opened),
// deduplicate replayed Codex rollouts, treat sandbox-written telemetry as untrusted diagnostic
// metadata that never gates verdicts, and strip skill slugs and target identifiers from mirrored
// custody outputs.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { OfferingSummary } from "../types.ts";
import type { ReadOnlyMount } from "./sandbox.ts";

export type { OfferingSummary };

export const RESOLVER_MODES = ["vector", "keyword", "hybrid", "static", "none"] as const;
export type ResolverMode = (typeof RESOLVER_MODES)[number];
export const DEFAULT_RESOLVER_MODE: ResolverMode = "static";

export const HOOK_STATUSES = ["ok", "timeout", "error", "missing"] as const;
export type OfferingHookStatus = (typeof HOOK_STATUSES)[number];

export const OFFERING_TELEMETRY_FILE = "offering.jsonl";
export const ARM_INDEX_MOUNT_PATH = "/offering/index.json";
export const DEFAULT_OFFERING_TOP_K = 5;
export const DEFAULT_OFFERING_TIMEOUT_MS = 5_000;
export const MAX_SANDBOX_TELEMETRY_BYTES = 4 * 1024 * 1024;
export const MAX_LOCAL_INDEX_BYTES = 16 * 1024 * 1024;
export const MAX_OFFERING_TURNS = 10_000;
const RRF_K = 60;

export const isResolverMode = (value: unknown): value is ResolverMode =>
  typeof value === "string" && (RESOLVER_MODES as readonly string[]).includes(value);

export const isOfferingHookStatus = (value: unknown): value is OfferingHookStatus =>
  typeof value === "string" && (HOOK_STATUSES as readonly string[]).includes(value);

export const normalizeSlug = (slug: string): string => slug.trim().toLowerCase();

/** Thrown when a masked control arm would receive a forbidden treatment slug or unsafe index. */
export class OfferingIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfferingIsolationError";
  }
}

/** Error with a machine-readable code for resolver telemetry. */
export class OfferingResolverError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OfferingResolverError";
  }
}

export interface SkillIndexEntry {
  slug: string;
  title?: string;
  description: string;
  keywords?: readonly string[];
  /** Optional embedding vector for offline vector or hybrid resolution. */
  embedding?: readonly number[];
  /** Optional static ordering priority (lower sorts first in static mode). */
  priority?: number;
}

export interface LocalSkillIndex {
  schema_version: 1;
  /** Arm scope this index was built for; never shared across masked controls and treatments. */
  arm: string;
  sha256?: string;
  skills: readonly SkillIndexEntry[];
}

export interface ResolveRequest {
  turn: number;
  query: string;
  resolver_mode: ResolverMode;
  arm: string;
  top_k: number;
  query_embedding?: readonly number[];
  signal?: AbortSignal;
}

export interface ResolveResult {
  offered_skills: string[];
  error_code?: string | null;
}

/** Evaluator-side resolver callback. Runs outside the trial container with no sandbox credentials. */
export type SkillResolver = (req: ResolveRequest) => Promise<ResolveResult> | ResolveResult;

/** Per-turn offering telemetry record written to offering.jsonl. */
export interface OfferingTurnTelemetry {
  turn: number;
  hook_fired: boolean;
  hook_status: OfferingHookStatus;
  resolver_mode: ResolverMode;
  offered_skills: string[];
  target_offered: boolean;
  latency_ms: number;
  error_code: string | null;
}

export interface OfferingConfig {
  mode: ResolverMode;
  /** Target skill slug used to compute target_offered in telemetry; never exposed in custody counters. */
  targetSkill?: string | null;
  /** Treatment slugs forbidden in this arm (for masked controls). Resolver fails closed if any appear. */
  forbiddenSlugs?: readonly string[];
  /** Arm label used for index validation and resolver requests. */
  arm?: string;
  /** Optional explicit arm aliases accepted alongside arm when validating a shared LocalSkillIndex. */
  allowedIndexArms?: readonly string[];
  /** Arm-scoped local index object or path to a JSON file. */
  index?: LocalSkillIndex | string;
  /** Optional evaluator-side resolver callback (overrides local index lookup when provided). */
  resolver?: SkillResolver;
  /** Optional stable identifier for a programmatic resolver callback (required by runOnHost for session cache keys). */
  resolverId?: string;
  /** Optional deterministic local embedder for vector or hybrid mode against a LocalSkillIndex. */
  embed?: (query: string) => Promise<readonly number[]> | readonly number[];
  /** Optional stable identifier for a programmatic embed callback (required by runOnHost for session cache keys). */
  embedId?: string;
  /** Maximum skills offered per turn (default 5). */
  topK?: number;
  /** Per-turn resolver timeout in ms (default 5000). */
  timeoutMs?: number;
  /** Defaults to true when an evaluator-side index or resolver runs; set false for non-injecting observation (target_offered stays false). */
  injectPrompt?: boolean;
  /** Require embeddings in hybrid mode instead of falling back to keyword ranking when absent. */
  strictEmbeddings?: boolean;
  /** Optional relative path under the agent's home directory where a sandbox hook may write diagnostic telemetry JSONL. */
  sandboxTelemetryRelPath?: string;
}

const CREDENTIAL_KEY = /api_?key|token|secret|password|credential|private_?key|access_?key|cookie|bearer/i;

function forbiddenSet(forbiddenSlugs?: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const s of forbiddenSlugs ?? []) {
    const norm = normalizeSlug(s);
    if (norm) set.add(norm);
  }
  return set;
}

function assertNoCredentials(obj: unknown, path = "index"): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) assertNoCredentials(obj[i], path + "[" + i + "]");
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (CREDENTIAL_KEY.test(k)) throw new OfferingIsolationError("local skill index may not carry credential field " + path + "." + k);
    if (v && typeof v === "object") assertNoCredentials(v, path + "." + k);
  }
}

/** Validates an arm-scoped local skill index and enforces arm scope and masked control slug isolation. */
export function validateArmSkillIndex(
  index: LocalSkillIndex,
  forbiddenSlugs?: readonly string[],
  expectedArm?: string,
  allowedIndexArms?: readonly string[],
): void {
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    throw new OfferingIsolationError("local skill index must be a JSON object");
  }
  assertNoCredentials(index);
  if (index.schema_version !== 1) throw new OfferingIsolationError("local skill index schema_version must be 1");
  if (typeof index.arm !== "string" || !index.arm.trim()) throw new OfferingIsolationError("local skill index requires a non-empty arm name");
  if (expectedArm !== undefined && expectedArm.trim()) {
    const allowed = new Set<string>([normalizeSlug(expectedArm), ...(allowedIndexArms ?? []).map(normalizeSlug).filter(Boolean)]);
    if (!allowed.has(normalizeSlug(index.arm))) {
      throw new OfferingIsolationError(
        "local skill index arm " + JSON.stringify(index.arm) + " does not match expected arm scope " + JSON.stringify(expectedArm),
      );
    }
  }
  if (!Array.isArray(index.skills)) throw new OfferingIsolationError("local skill index skills must be an array");
  const forbidden = forbiddenSet(forbiddenSlugs);
  const seen = new Set<string>();
  for (let i = 0; i < index.skills.length; i++) {
    const entry = index.skills[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new OfferingIsolationError("local skill index entry " + i + " must be an object");
    }
    if (typeof entry.slug !== "string" || !entry.slug.trim()) {
      throw new OfferingIsolationError("local skill index entry " + i + " requires a non-empty slug");
    }
    const norm = normalizeSlug(entry.slug);
    if (seen.has(norm)) throw new OfferingIsolationError("local skill index repeats slug " + entry.slug);
    seen.add(norm);
    if (forbidden.has(norm)) {
      throw new OfferingIsolationError("masked control arm " + JSON.stringify(index.arm) + " index contains forbidden treatment slug " + JSON.stringify(entry.slug));
    }
    if (typeof entry.description !== "string") {
      throw new OfferingIsolationError("local skill index entry " + entry.slug + " requires a string description");
    }
    if (entry.keywords !== undefined && (!Array.isArray(entry.keywords) || !entry.keywords.every((k: unknown) => typeof k === "string"))) {
      throw new OfferingIsolationError("local skill index entry " + entry.slug + " keywords must be strings");
    }
    if (entry.embedding !== undefined) {
      if (!Array.isArray(entry.embedding) || !entry.embedding.length || !entry.embedding.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
        throw new OfferingIsolationError("local skill index entry " + entry.slug + " embedding must be a non-empty array of finite numbers");
      }
    }
    if (entry.priority !== undefined && (typeof entry.priority !== "number" || !Number.isFinite(entry.priority))) {
      throw new OfferingIsolationError("local skill index entry " + entry.slug + " priority must be a finite number");
    }
  }
}

function readRegularFileBounded(filePath: string, maxBytes: number): Buffer {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new OfferingIsolationError("refusing non-regular file or symlink: " + filePath);
  }
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) throw new OfferingIsolationError("refusing non-regular file: " + filePath);
    if (fst.size > maxBytes) throw new OfferingIsolationError("file exceeds size limit (" + maxBytes + " bytes): " + filePath);
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Loads and validates a LocalSkillIndex from memory or a regular JSON file. */
export function loadLocalSkillIndex(
  indexOrPath: LocalSkillIndex | string,
  forbiddenSlugs?: readonly string[],
  expectedArm?: string,
  allowedIndexArms?: readonly string[],
): LocalSkillIndex {
  let index: LocalSkillIndex;
  if (typeof indexOrPath === "string") {
    const raw = readRegularFileBounded(indexOrPath, MAX_LOCAL_INDEX_BYTES);
    try {
      index = JSON.parse(raw.toString("utf8")) as LocalSkillIndex;
    } catch (error) {
      throw new OfferingIsolationError("local skill index is not valid JSON: " + (error instanceof Error ? error.message : String(error)));
    }
  } else {
    index = indexOrPath;
  }
  validateArmSkillIndex(index, forbiddenSlugs, expectedArm, allowedIndexArms);
  return index;
}

/** Canonicalizes a validated LocalSkillIndex and returns its payload and SHA-256 digest. */
export function serializeLocalSkillIndex(index: LocalSkillIndex): { payload: string; sha256: string } {
  const canonicalSkills = [...index.skills].sort((a, b) => a.slug.localeCompare(b.slug));
  const payload = JSON.stringify({ schema_version: 1, arm: index.arm, skills: canonicalSkills }, null, 2) + "\n";
  return { payload, sha256: createHash("sha256").update(payload).digest("hex") };
}

/**
 * Materializes a validated arm-scoped local skill index outside the agent work directory and
 * returns a read-only container mount plus non-credential resolver env vars.
 */
export function prepareArmIndexMount(opts: {
  dir: string;
  index: LocalSkillIndex | string;
  mode: ResolverMode;
  forbiddenSlugs?: readonly string[];
  expectedArm?: string;
  allowedIndexArms?: readonly string[];
  mountPath?: string;
}): { mount: ReadOnlyMount; env: Record<string, string>; indexSha256: string } {
  if (!isResolverMode(opts.mode)) throw new OfferingIsolationError("invalid resolver mode: " + String(opts.mode));
  const loaded = loadLocalSkillIndex(opts.index, opts.forbiddenSlugs, opts.expectedArm, opts.allowedIndexArms);
  const { payload, sha256: indexSha256 } = serializeLocalSkillIndex(loaded);
  const mountPath = opts.mountPath ?? ARM_INDEX_MOUNT_PATH;
  if (!mountPath.startsWith("/") || mountPath.includes("..") || mountPath.includes("://")) {
    throw new OfferingIsolationError("invalid container mount path for local skill index: " + mountPath);
  }
  mkdirSync(opts.dir, { recursive: true });
  const hostPath = join(opts.dir, "offering-index.json");
  const tmpPath = join(opts.dir, ".offering-index.tmp-" + randomUUID());
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    chmodSync(tmpPath, 0o444);
    renameSync(tmpPath, hostPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return {
    mount: { host: hostPath, path: mountPath },
    env: {
      GSTACK_EVAL_RESOLVER_MODE: opts.mode,
      GSTACK_EVAL_RESOLVER_INDEX: mountPath,
    },
    indexSha256,
  };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function rankStatic(skills: readonly SkillIndexEntry[], topK: number): string[] {
  return [...skills]
    .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER) || a.slug.localeCompare(b.slug))
    .slice(0, topK)
    .map((s) => s.slug);
}

function rankKeyword(skills: readonly SkillIndexEntry[], query: string, topK: number): string[] {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length || !skills.length) return [];
  const docs = skills.map((s) => {
    const slugTokens = tokenize(s.slug);
    const kwTokens = (s.keywords ?? []).flatMap(tokenize);
    const bodyTokens = [...tokenize(s.title ?? ""), ...tokenize(s.description)];
    const tf = new Map<string, number>();
    for (const t of bodyTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of kwTokens) tf.set(t, (tf.get(t) ?? 0) + 2);
    for (const t of slugTokens) tf.set(t, (tf.get(t) ?? 0) + 3);
    const len = Math.max(1, bodyTokens.length + kwTokens.length + slugTokens.length);
    return { slug: s.slug, tf, len };
  });
  const avgLen = docs.reduce((sum, d) => sum + d.len, 0) / docs.length;
  const df = new Map<string, number>();
  for (const term of qTokens) {
    let count = 0;
    for (const d of docs) if (d.tf.has(term)) count++;
    df.set(term, count);
  }
  const k1 = 1.5;
  const b = 0.75;
  const scored: { slug: string; score: number }[] = [];
  for (const d of docs) {
    let score = 0;
    for (const term of qTokens) {
      const freq = d.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (d.len / avgLen))));
    }
    if (score > 0) scored.push({ slug: d.slug, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    .slice(0, topK)
    .map((s) => s.slug);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new OfferingResolverError("E_RESOLVER_DIM_MISMATCH", "query embedding dimension " + a.length + " does not match index dimension " + b.length);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function rankVector(skills: readonly SkillIndexEntry[], queryEmbedding: readonly number[], topK: number): string[] {
  const embedded = skills.filter((s) => Array.isArray(s.embedding) && s.embedding.length > 0);
  if (!embedded.length) {
    throw new OfferingResolverError("E_RESOLVER_NO_INDEX_EMBEDDINGS", "local skill index has no embeddings for vector resolution");
  }
  const scored = embedded
    .map((s) => ({ slug: s.slug, score: cosineSimilarity(queryEmbedding, s.embedding!) }))
    .filter((s) => s.score > 0);
  return scored
    .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    .slice(0, topK)
    .map((s) => s.slug);
}

function fuseRrf(rankings: readonly (readonly string[])[], topK: number): string[] {
  const scores = new Map<string, number>();
  for (const list of rankings) {
    for (let i = 0; i < list.length; i++) {
      const slug = list[i]!;
      scores.set(slug, (scores.get(slug) ?? 0) + 1 / (RRF_K + i + 1));
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topK)
    .map(([slug]) => slug);
}

/**
 * Creates a deterministic, zero-network SkillResolver backed by an arm-scoped LocalSkillIndex.
 * Supports all five resolver modes (vector, keyword, hybrid, static, none) and fails closed on
 * forbidden treatment slugs.
 */
export function createLocalIndexResolver(
  index: LocalSkillIndex,
  opts: {
    embed?: (query: string) => Promise<readonly number[]> | readonly number[];
    forbiddenSlugs?: readonly string[];
    strictEmbeddings?: boolean;
  } = {},
): SkillResolver {
  validateArmSkillIndex(index, opts.forbiddenSlugs);
  const forbidden = forbiddenSet(opts.forbiddenSlugs);
  return async (req: ResolveRequest): Promise<ResolveResult> => {
    const topK = Math.max(0, Math.floor(req.top_k));
    if (req.resolver_mode === "none" || topK === 0) return { offered_skills: [], error_code: null };
    let offered: string[] = [];
    if (req.resolver_mode === "static") {
      offered = rankStatic(index.skills, topK);
    } else if (req.resolver_mode === "keyword") {
      offered = rankKeyword(index.skills, req.query, topK);
    } else if (req.resolver_mode === "vector") {
      const qVec = req.query_embedding ?? (opts.embed ? await opts.embed(req.query) : undefined);
      if (!qVec || !qVec.length) {
        throw new OfferingResolverError("E_RESOLVER_NO_QUERY_EMBEDDING", "vector mode requires query_embedding or an embed callback");
      }
      offered = rankVector(index.skills, qVec, topK);
    } else if (req.resolver_mode === "hybrid") {
      const kw = rankKeyword(index.skills, req.query, index.skills.length);
      const hasIndexEmbeddings = index.skills.some((s) => Array.isArray(s.embedding) && s.embedding.length > 0);
      const qVec = req.query_embedding ?? (opts.embed ? await opts.embed(req.query) : undefined);
      if (hasIndexEmbeddings && qVec && qVec.length) {
        const vec = rankVector(index.skills, qVec, index.skills.length);
        offered = fuseRrf([kw, vec], topK);
      } else if (opts.strictEmbeddings) {
        throw new OfferingResolverError(
          hasIndexEmbeddings ? "E_RESOLVER_NO_QUERY_EMBEDDING" : "E_RESOLVER_NO_INDEX_EMBEDDINGS",
          "hybrid mode with strictEmbeddings requires both index embeddings and a query embedding",
        );
      } else {
        offered = kw.slice(0, topK);
      }
    }
    for (const slug of offered) {
      if (forbidden.has(normalizeSlug(slug))) {
        throw new OfferingIsolationError("resolver attempted to offer forbidden slug " + JSON.stringify(slug) + " to masked control arm " + JSON.stringify(req.arm));
      }
    }
    return { offered_skills: offered, error_code: null };
  };
}

/** Formats a compact, deterministic prompt block listing offered skill slugs for a turn. */
export function formatOfferedSkillsBlock(offeredSkills: readonly string[]): string {
  return "[Offered skills for this turn: " + offeredSkills.join(", ") + "]";
}

/**
 * Applies an evaluator-side offered-skills prompt block while preserving any leading /command
 * at index 0 so host native slash-command expansion keeps working.
 */
export function applyOfferedSkillsBlock(prompt: string, promptBlock: string | null): string {
  if (!promptBlock) return prompt;
  if (/^\/\S+/.test(prompt)) {
    return prompt + "\n\n" + promptBlock;
  }
  return promptBlock + "\n\n" + prompt;
}

function extractErrorCode(error: unknown): string {
  if (error instanceof OfferingResolverError) return error.code;
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code.trim()) {
    return (error as { code: string }).code.trim().slice(0, 64);
  }
  return "RESOLVER_ERROR";
}

function dedupeSlugs(slugs: readonly unknown[], topK: number): string[] {
  if (!Number.isFinite(topK) || topK <= 0) return [];
  const limit = Math.floor(topK);
  if (limit <= 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of slugs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeSlug(trimmed);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Evaluates skill offering for a single turn on the evaluator side and returns exact-schema
 * per-turn telemetry plus an optional prompt block when injectPrompt is enabled.
 * Fails closed with OfferingIsolationError if a masked control would ever receive a forbidden slug.
 */
export async function evaluateTurnOffering(
  config: OfferingConfig,
  input: { turn: number; query: string; queryEmbedding?: readonly number[] },
): Promise<{ telemetry: OfferingTurnTelemetry; promptBlock: string | null }> {
  const mode = config.mode;
  if (!isResolverMode(mode)) throw new OfferingIsolationError("invalid resolver mode: " + String(mode));
  const turn = Math.max(1, Math.floor(input.turn));
  const topK = config.topK ?? DEFAULT_OFFERING_TOP_K;
  const timeoutMs = config.timeoutMs ?? DEFAULT_OFFERING_TIMEOUT_MS;
  const forbidden = forbiddenSet(config.forbiddenSlugs);
  const targetNorm = config.targetSkill ? normalizeSlug(config.targetSkill) : null;

  if (mode === "none") {
    return {
      telemetry: {
        turn,
        hook_fired: false,
        hook_status: "missing",
        resolver_mode: "none",
        offered_skills: [],
        target_offered: false,
        latency_ms: 0,
        error_code: null,
      },
      promptBlock: null,
    };
  }

  let resolver: SkillResolver | null = config.resolver ?? null;
  if (!resolver && config.index !== undefined) {
    const loaded = loadLocalSkillIndex(config.index, config.forbiddenSlugs, config.arm, config.allowedIndexArms);
    resolver = createLocalIndexResolver(loaded, {
      ...(config.embed ? { embed: config.embed } : {}),
      ...(config.forbiddenSlugs ? { forbiddenSlugs: config.forbiddenSlugs } : {}),
      ...(config.strictEmbeddings !== undefined ? { strictEmbeddings: config.strictEmbeddings } : {}),
    });
  }

  if (!resolver) {
    return {
      telemetry: {
        turn,
        hook_fired: false,
        hook_status: "missing",
        resolver_mode: mode,
        offered_skills: [],
        target_offered: false,
        latency_ms: 0,
        error_code: null,
      },
      promptBlock: null,
    };
  }

  const started = performance.now();
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
        reject(new OfferingResolverError("RESOLVER_TIMEOUT", "offering resolver timed out after " + timeoutMs + " ms"));
      }, timeoutMs);
    });
    const resolved = await Promise.race([
      Promise.resolve(
        resolver({
          turn,
          query: input.query,
          resolver_mode: mode,
          arm: config.arm ?? "unknown",
          top_k: topK,
          ...(input.queryEmbedding ? { query_embedding: input.queryEmbedding } : {}),
          signal: abort.signal,
        }),
      ),
      timeoutPromise,
    ]);
    const latency_ms = Math.max(0, Math.round(performance.now() - started));
    if (!resolved || typeof resolved !== "object" || !Array.isArray(resolved.offered_skills)) {
      return {
        telemetry: {
          turn,
          hook_fired: true,
          hook_status: "error",
          resolver_mode: mode,
          offered_skills: [],
          target_offered: false,
          latency_ms,
          error_code: "RESOLVER_INVALID_RESULT",
        },
        promptBlock: null,
      };
    }
    const offered = dedupeSlugs(resolved.offered_skills, topK);
    for (const slug of offered) {
      if (forbidden.has(normalizeSlug(slug))) {
        throw new OfferingIsolationError(
          "masked control arm " + JSON.stringify(config.arm ?? "control") + " received forbidden treatment slug " + JSON.stringify(slug),
        );
      }
    }
    if (resolved.error_code) {
      return {
        telemetry: {
          turn,
          hook_fired: true,
          hook_status: "error",
          resolver_mode: mode,
          offered_skills: [],
          target_offered: false,
          latency_ms,
          error_code: String(resolved.error_code).slice(0, 64),
        },
        promptBlock: null,
      };
    }
    const shouldInject = config.injectPrompt !== false;
    const promptBlock = shouldInject && offered.length > 0 ? formatOfferedSkillsBlock(offered) : null;
    const delivered = promptBlock !== null;
    const deliveredSkills = delivered ? offered : [];
    const target_offered =
      delivered && targetNorm !== null && !forbidden.has(targetNorm) && deliveredSkills.some((s) => normalizeSlug(s) === targetNorm);
    const telemetry: OfferingTurnTelemetry = {
      turn,
      hook_fired: true,
      hook_status: "ok",
      resolver_mode: mode,
      offered_skills: deliveredSkills,
      target_offered,
      latency_ms,
      error_code: null,
    };
    return { telemetry, promptBlock };
  } catch (error) {
    if (error instanceof OfferingIsolationError) throw error;
    const latency_ms = Math.max(0, Math.round(performance.now() - started));
    return {
      telemetry: {
        turn,
        hook_fired: true,
        hook_status: timedOut ? "timeout" : "error",
        resolver_mode: mode,
        offered_skills: [],
        target_offered: false,
        latency_ms,
        error_code: timedOut ? "RESOLVER_TIMEOUT" : extractErrorCode(error),
      },
      promptBlock: null,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Formats one OfferingTurnTelemetry row as a single JSON line with canonical field order. */
export function formatOfferingLine(row: OfferingTurnTelemetry): string {
  const canonical: OfferingTurnTelemetry = {
    turn: Math.max(1, Math.floor(row.turn)),
    hook_fired: Boolean(row.hook_fired),
    hook_status: isOfferingHookStatus(row.hook_status) ? row.hook_status : "error",
    resolver_mode: isResolverMode(row.resolver_mode) ? row.resolver_mode : DEFAULT_RESOLVER_MODE,
    offered_skills: Array.isArray(row.offered_skills) ? row.offered_skills.filter((s): s is string => typeof s === "string") : [],
    target_offered: Boolean(row.target_offered),
    latency_ms: typeof row.latency_ms === "number" && Number.isFinite(row.latency_ms) && row.latency_ms >= 0 ? Math.round(row.latency_ms) : 0,
    error_code: typeof row.error_code === "string" && row.error_code.length > 0 ? row.error_code : null,
  };
  return JSON.stringify(canonical);
}

/** Appends one validated offering telemetry record to a JSONL file. */
export function appendOfferingTelemetry(filePath: string, row: OfferingTurnTelemetry): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, formatOfferingLine(row) + "\n");
}

function parseOfferingObject(raw: unknown): OfferingTurnTelemetry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.turn !== "number" || !Number.isInteger(o.turn) || o.turn < 1 || o.turn > MAX_OFFERING_TURNS) return null;
  if (typeof o.hook_fired !== "boolean") return null;
  if (!isOfferingHookStatus(o.hook_status)) return null;
  if (!isResolverMode(o.resolver_mode)) return null;
  if (!Array.isArray(o.offered_skills) || !o.offered_skills.every((s) => typeof s === "string")) return null;
  if (typeof o.target_offered !== "boolean") return null;
  if (typeof o.latency_ms !== "number" || !Number.isFinite(o.latency_ms) || o.latency_ms < 0) return null;
  if (o.error_code !== null && typeof o.error_code !== "string") return null;
  return {
    turn: o.turn,
    hook_fired: o.hook_fired,
    hook_status: o.hook_status,
    resolver_mode: o.resolver_mode,
    offered_skills: [...o.offered_skills],
    target_offered: o.target_offered,
    latency_ms: Math.round(o.latency_ms),
    error_code: o.error_code,
  };
}

/** Parses valid OfferingTurnTelemetry rows from a JSONL string, skipping blank or malformed lines. */
export function parseOfferingTelemetry(jsonl: string): OfferingTurnTelemetry[] {
  const rows: OfferingTurnTelemetry[] = [];
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const row = parseOfferingObject(parsed);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Deduplicates offering telemetry rows by turn number (handling replayed Codex rollouts and
 * duplicate hook writes). A real hook firing supersedes a missing placeholder for the same turn;
 * otherwise the first valid record for that turn wins. Returns rows sorted ascending by turn.
 */
export function dedupeOfferingRows(rows: readonly OfferingTurnTelemetry[]): OfferingTurnTelemetry[] {
  const byTurn = new Map<number, OfferingTurnTelemetry>();
  for (const row of rows) {
    const existing = byTurn.get(row.turn);
    if (!existing) {
      byTurn.set(row.turn, row);
      continue;
    }
    if (!existing.hook_fired && row.hook_fired) {
      byTurn.set(row.turn, row);
    }
  }
  return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
}

/**
 * Ensures every turn 1..totalTurns appears exactly once in the telemetry stream, inserting
 * hook_fired=false / hook_status="missing" rows for turns where no hook fired.
 */
export function reconcileOfferingTurns(opts: {
  totalTurns: number;
  rows: readonly OfferingTurnTelemetry[];
  resolverMode: ResolverMode;
}): OfferingTurnTelemetry[] {
  const maxTurn = Math.min(MAX_OFFERING_TURNS, Math.max(0, Math.floor(opts.totalTurns)));
  const boundedRows = opts.rows.filter((r) => Number.isInteger(r.turn) && r.turn >= 1 && r.turn <= maxTurn);
  const deduped = dedupeOfferingRows(boundedRows);
  const byTurn = new Map<number, OfferingTurnTelemetry>(deduped.map((r) => [r.turn, r]));
  const out: OfferingTurnTelemetry[] = [];
  for (let turn = 1; turn <= maxTurn; turn++) {
    const existing = byTurn.get(turn);
    if (existing) out.push(existing);
    else {
      out.push({
        turn,
        hook_fired: false,
        hook_status: "missing",
        resolver_mode: opts.resolverMode,
        offered_skills: [],
        target_offered: false,
        latency_ms: 0,
        error_code: null,
      });
    }
  }
  return out;
}

/**
 * Extracts per-turn offering telemetry from dedicated structured hook events in a Codex rollout
 * JSONL (type="event_msg" with payload.offering_telemetry, or top-level type="offering_telemetry").
 * Never parses free-text tool outputs (function_call_output, assistant text, etc.), deduplicates
 * replayed entries across resumes by event id and turn number, and rejects out-of-range turns.
 */
export function extractCodexRolloutOffering(
  rollout: string,
  opts: { resolverMode?: ResolverMode; targetSkill?: string | null; forbiddenSlugs?: readonly string[]; maxTurn?: number } = {},
): OfferingTurnTelemetry[] {
  if (opts.resolverMode === "none") return [];
  const forbidden = forbiddenSet(opts.forbiddenSlugs);
  const targetNorm = opts.targetSkill ? normalizeSlug(opts.targetSkill) : null;
  const maxAllowedTurn =
    opts.maxTurn !== undefined ? Math.min(MAX_OFFERING_TURNS, Math.max(0, Math.floor(opts.maxTurn))) : MAX_OFFERING_TURNS;
  const seenEvents = new Set<string>();
  const rawRows: OfferingTurnTelemetry[] = [];
  let userMsgTurns = 0;
  let responseUserTurns = 0;

  for (const line of rollout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    if (obj.type === "event_msg" && (obj.payload as Record<string, unknown> | undefined)?.type === "user_message") {
      userMsgTurns++;
    } else if (obj.type === "response_item" && (obj.payload as Record<string, unknown> | undefined)?.role === "user") {
      responseUserTurns++;
    }
    const inferredTurn = userMsgTurns > 0 ? userMsgTurns : responseUserTurns;

    // Accept only explicit hook/telemetry event envelopes; never inspect response_item or tool stdout.
    if (obj.type !== "event_msg" && obj.type !== "offering_telemetry") continue;
    const payload = (obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload) ? obj.payload : obj) as Record<string, unknown>;
    const eventId =
      typeof payload.event_id === "string"
        ? payload.event_id
        : typeof obj.id === "string"
          ? obj.id
          : null;

    let candidate: unknown = null;
    if (payload.offering_telemetry && typeof payload.offering_telemetry === "object" && !Array.isArray(payload.offering_telemetry)) {
      candidate = payload.offering_telemetry;
    } else if (obj.type === "offering_telemetry" && typeof payload.hook_fired === "boolean" && isOfferingHookStatus(payload.hook_status)) {
      candidate = payload;
    }

    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const c = candidate as Record<string, unknown>;
    const turn = typeof c.turn === "number" && Number.isInteger(c.turn) && c.turn >= 1 ? c.turn : Math.max(1, inferredTurn);
    if (turn > maxAllowedTurn) continue;
    const dedupeKey = eventId ? "id:" + eventId : "turn:" + turn + ":" + JSON.stringify(c.offered_skills ?? []);
    if (seenEvents.has(dedupeKey)) continue;
    seenEvents.add(dedupeKey);

    const row = parseOfferingObject({
      turn,
      hook_fired: typeof c.hook_fired === "boolean" ? c.hook_fired : true,
      hook_status: isOfferingHookStatus(c.hook_status) ? c.hook_status : "ok",
      resolver_mode: isResolverMode(c.resolver_mode) ? c.resolver_mode : (opts.resolverMode ?? DEFAULT_RESOLVER_MODE),
      offered_skills: Array.isArray(c.offered_skills) ? c.offered_skills : [],
      target_offered: false,
      latency_ms: typeof c.latency_ms === "number" && Number.isFinite(c.latency_ms) && c.latency_ms >= 0 ? c.latency_ms : 0,
      error_code: typeof c.error_code === "string" ? c.error_code : null,
    });
    if (!row) continue;

    // Strip any forbidden treatment slug from untrusted rollout/sandbox telemetry.
    const cleanSkills = row.offered_skills.filter((s) => !forbidden.has(normalizeSlug(s)));
    const target_offered =
      targetNorm !== null && !forbidden.has(targetNorm) && row.hook_status === "ok" && cleanSkills.some((s) => normalizeSlug(s) === targetNorm);
    rawRows.push({
      ...row,
      offered_skills: cleanSkills,
      target_offered,
    });
  }

  return dedupeOfferingRows(rawRows);
}

/**
 * Reads sandbox-written offering telemetry strictly as untrusted diagnostic data.
 * Refuses symlinks, enforces a byte cap, strips forbidden slugs, recomputes target_offered from
 * targetSkill, never throws, and never gates trial verdicts.
 */
export function readSandboxOfferingTelemetry(
  filePath: string,
  opts: {
    maxBytes?: number;
    defaultResolverMode?: ResolverMode;
    targetSkill?: string | null;
    forbiddenSlugs?: readonly string[];
    maxTurn?: number;
  } = {},
): { rows: OfferingTurnTelemetry[]; diagnostic_warnings: string[] } {
  const warnings: string[] = [];
  if (opts.defaultResolverMode === "none") {
    if (existsSync(filePath)) warnings.push("sandbox offering telemetry ignored in resolver_mode=none");
    return { rows: [], diagnostic_warnings: warnings };
  }
  if (!existsSync(filePath)) return { rows: [], diagnostic_warnings: warnings };
  const maxAllowedTurn =
    opts.maxTurn !== undefined ? Math.min(MAX_OFFERING_TURNS, Math.max(0, Math.floor(opts.maxTurn))) : MAX_OFFERING_TURNS;
  let raw: Buffer;
  try {
    raw = readRegularFileBounded(filePath, opts.maxBytes ?? MAX_SANDBOX_TELEMETRY_BYTES);
  } catch (error) {
    warnings.push("sandbox offering telemetry ignored: " + (error instanceof Error ? error.message : String(error)));
    return { rows: [], diagnostic_warnings: warnings };
  }
  const forbidden = forbiddenSet(opts.forbiddenSlugs);
  const targetNorm = opts.targetSkill ? normalizeSlug(opts.targetSkill) : null;
  const parsed: OfferingTurnTelemetry[] = [];
  let badLines = 0;
  for (const line of raw.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      badLines++;
      continue;
    }
    const row = parseOfferingObject(obj);
    if (!row) {
      badLines++;
      continue;
    }
    if (row.turn > maxAllowedTurn) {
      warnings.push("sandbox offering telemetry ignored out-of-range turn " + row.turn + " (max " + maxAllowedTurn + ")");
      continue;
    }
    const filtered = row.offered_skills.filter((s) => !forbidden.has(normalizeSlug(s)));
    if (filtered.length !== row.offered_skills.length) {
      warnings.push("sandbox offering telemetry claimed forbidden slug on turn " + row.turn + "; stripped as untrusted diagnostic");
    }
    const target_offered =
      targetNorm !== null
        ? !forbidden.has(targetNorm) && row.hook_status === "ok" && filtered.some((s) => normalizeSlug(s) === targetNorm)
        : false;
    parsed.push({
      ...row,
      resolver_mode: row.resolver_mode ?? opts.defaultResolverMode ?? DEFAULT_RESOLVER_MODE,
      offered_skills: filtered,
      target_offered,
    });
  }
  if (badLines > 0) warnings.push("sandbox offering telemetry had " + badLines + " malformed line(s)");
  return { rows: dedupeOfferingRows(parsed), diagnostic_warnings: warnings };
}

/**
 * Computes session summary counters strictly from offering telemetry JSONL (or parsed rows),
 * never from opened. Deduplicates replayed turn entries before counting.
 */
export function summarizeOfferingTelemetry(
  jsonlOrRows: string | readonly OfferingTurnTelemetry[],
): OfferingSummary {
  const parsed = typeof jsonlOrRows === "string" ? parseOfferingTelemetry(jsonlOrRows) : jsonlOrRows;
  const rows = dedupeOfferingRows(parsed);
  let turns_hook_fired = 0;
  let turns_target_offered = 0;
  let hook_error_turns = 0;
  for (const r of rows) {
    if (r.hook_fired) turns_hook_fired++;
    if (r.target_offered) turns_target_offered++;
    if (r.hook_status === "error" || r.hook_status === "timeout") hook_error_turns++;
  }
  return {
    turns_total: rows.length,
    turns_hook_fired,
    turns_target_offered,
    hook_error_turns,
  };
}

/**
 * Pure allowlisted custody projection for mirrored outputs: the four counters only,
 * with zero skill slugs, target identifiers, paths, or error strings.
 */
export function sanitizeOfferingForCustody(summary: OfferingSummary): OfferingSummary {
  return {
    turns_total: Math.max(0, Math.floor(Number.isFinite(summary.turns_total) ? summary.turns_total : 0)),
    turns_hook_fired: Math.max(0, Math.floor(Number.isFinite(summary.turns_hook_fired) ? summary.turns_hook_fired : 0)),
    turns_target_offered: Math.max(0, Math.floor(Number.isFinite(summary.turns_target_offered) ? summary.turns_target_offered : 0)),
    hook_error_turns: Math.max(0, Math.floor(Number.isFinite(summary.hook_error_turns) ? summary.hook_error_turns : 0)),
  };
}

/** Aggregates per-session offering counters across a run: counts only, never a skill or target. */
export function aggregateOfferingSummaries(summaries: readonly OfferingSummary[]): OfferingSummary {
  let turns_total = 0;
  let turns_hook_fired = 0;
  let turns_target_offered = 0;
  let hook_error_turns = 0;
  for (const raw of summaries) {
    const s = sanitizeOfferingForCustody(raw);
    turns_total += s.turns_total;
    turns_hook_fired += s.turns_hook_fired;
    turns_target_offered += s.turns_target_offered;
    hook_error_turns += s.hook_error_turns;
  }
  return { turns_total, turns_hook_fired, turns_target_offered, hook_error_turns };
}

/**
 * Stateful per-session recorder used by host adapters to emit offering.jsonl and derive
 * OfferingSummary strictly from that JSONL at session close.
 */
export class OfferingRecorder {
  private readonly rowsByTurn = new Map<number, OfferingTurnTelemetry>();
  private readonly resolvedConfig: OfferingConfig;
  readonly warnings: string[] = [];

  constructor(
    readonly config: OfferingConfig,
    readonly filePath: string,
  ) {
    if (config.mode !== "none" && !config.resolver && config.index !== undefined) {
      const loaded = loadLocalSkillIndex(config.index, config.forbiddenSlugs, config.arm, config.allowedIndexArms);
      const resolver = createLocalIndexResolver(loaded, {
        ...(config.embed ? { embed: config.embed } : {}),
        ...(config.forbiddenSlugs ? { forbiddenSlugs: config.forbiddenSlugs } : {}),
        ...(config.strictEmbeddings !== undefined ? { strictEmbeddings: config.strictEmbeddings } : {}),
      });
      this.resolvedConfig = { ...config, index: loaded, resolver };
    } else {
      this.resolvedConfig = config;
    }
  }

  async recordTurn(turn: number, query: string): Promise<{ telemetry: OfferingTurnTelemetry; promptBlock: string | null }> {
    const res = await evaluateTurnOffering(this.resolvedConfig, { turn, query });
    this.mergeRow(res.telemetry);
    return res;
  }

  recordMissingTurn(turn: number): void {
    if (this.rowsByTurn.has(turn)) return;
    this.rowsByTurn.set(turn, {
      turn,
      hook_fired: false,
      hook_status: "missing",
      resolver_mode: this.config.mode,
      offered_skills: [],
      target_offered: false,
      latency_ms: 0,
      error_code: null,
    });
  }

  ingestCodexRollout(rollout: string, maxTurn?: number): void {
    if (this.config.mode === "none") return;
    const extracted = extractCodexRolloutOffering(rollout, {
      resolverMode: this.config.mode,
      targetSkill: this.config.targetSkill,
      forbiddenSlugs: this.config.forbiddenSlugs,
      ...(maxTurn !== undefined ? { maxTurn } : {}),
    });
    for (const row of extracted) this.mergeRow(row);
  }

  ingestSandboxFile(path: string, maxTurn?: number): void {
    const { rows, diagnostic_warnings } = readSandboxOfferingTelemetry(path, {
      defaultResolverMode: this.config.mode,
      targetSkill: this.config.targetSkill,
      forbiddenSlugs: this.config.forbiddenSlugs,
      ...(maxTurn !== undefined ? { maxTurn } : {}),
    });
    this.warnings.push(...diagnostic_warnings);
    if (this.config.mode === "none") return;
    for (const row of rows) this.mergeRow(row);
  }

  private mergeRow(row: OfferingTurnTelemetry): void {
    const existing = this.rowsByTurn.get(row.turn);
    if (!existing || (!existing.hook_fired && row.hook_fired)) {
      this.rowsByTurn.set(row.turn, row);
    }
  }

  /**
   * Reconciles all turns 1..totalTurns, writes the canonical offering.jsonl file, and derives
   * OfferingSummary strictly by reading back that JSONL.
   */
  finalize(totalTurns: number): OfferingSummary {
    const reconciled = reconcileOfferingTurns({
      totalTurns,
      rows: [...this.rowsByTurn.values()],
      resolverMode: this.config.mode,
    });
    mkdirSync(dirname(this.filePath), { recursive: true });
    const body = reconciled.map(formatOfferingLine).join("\n") + (reconciled.length ? "\n" : "");
    writeFileSync(this.filePath, body);
    const onDisk = readFileSync(this.filePath, "utf8");
    return sanitizeOfferingForCustody(summarizeOfferingTelemetry(onDisk));
  }
}
