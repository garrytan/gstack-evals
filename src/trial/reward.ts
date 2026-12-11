// Harbor-compatible separate artifact-only verifier staging and multi-channel reward/grading bundles.
//
// Separate verifier mode stages only explicitly declared deliverable paths or globs from the agent workspace into a
// clean destination directory, refusing path traversal and symlink escapes outside srcDir and computing SHA-256
// digests for every staged artifact. Separating generation from grading enables network-disabled verification and $0
// offline regrading of stored deliverables.
//
// writeRewardBundle writes both reward.json (strict binary pass 0/1 plus multi-channel partial credit) and
// grading.json (deterministic per-check outcomes and staged artifact digests).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { isInfraErrorKind, type InfraErrorKind } from "./stop-codes.ts";

export type DeliverableStageErrorCause = "submission" | "config";

export class DeliverableStageError extends Error {
  readonly causeKind: DeliverableStageErrorCause;

  constructor(message: string, causeKind: DeliverableStageErrorCause = "config") {
    super(message);
    this.name = "DeliverableStageError";
    this.causeKind = causeKind;
  }
}

export const DEFAULT_MAX_STAGED_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_STAGED_TOTAL_BYTES = 256 * 1024 * 1024;

export interface StageDeliverablesOptions {
  /** Maximum size in bytes allowed for any single staged deliverable file (default 64 MiB). */
  maxFileBytes?: number;
  /** Maximum aggregate bytes across all staged deliverable files (default 256 MiB). */
  maxTotalBytes?: number;
}

export interface StagedArtifact {
  path: string;
  sha256: string;
  bytes: number;
  /** File permission mode preserved on staging (0o644 plus preserved executable bits). */
  mode?: number;
}

export interface StagedDeliverablesResult {
  src_dir: string;
  dst_dir: string;
  declared: string[];
  artifacts: StagedArtifact[];
  missing: string[];
  submission_exists: boolean;
  total_bytes: number;
  regrade_inputs_sha256: string;
}

export interface GradingCheckResult {
  id: string;
  passed: boolean;
  weight?: number;
  measured?: number | string | boolean | null;
  limit?: number | string | boolean | null;
  error?: string | null;
}

export interface RewardBundleInput {
  /** Strict binary pass override (0/1 or boolean). Derived automatically when omitted. */
  pass?: boolean | 0 | 1;
  submission_exists: boolean;
  build_ok: boolean;
  /** Optional per-check records for grading.json; when provided, checks_passed/checks_total must agree or be omitted. */
  checks?: readonly GradingCheckResult[];
  checks_passed?: number;
  checks_total?: number;
  /** Optional explicit overall_score in [0, 1]; otherwise computed from submission_exists, build_ok, and checks. */
  overall_score?: number;
  /** Infrastructure error classification (null when no infrastructure failure occurred). */
  infra_error?: InfraErrorKind | null;
  /** SHA-256 hex digest of staged deliverables or regrade inputs. */
  regrade_inputs_sha256: string;
  /** Optional staged artifact manifest for grading.json provenance. */
  staged_artifacts?: readonly StagedArtifact[];
  /** Optional ISO-8601 UTC timestamp (defaults to current UTC time). */
  timestamp_utc?: string;
  /** Optional task identifier recorded in grading.json. */
  task_id?: string;
  /** Optional verifier isolation mode recorded in grading.json. */
  verifier_mode?: "separate" | "workspace";
}

export interface RewardJson {
  schema_version: 1;
  reward: 0 | 1;
  pass: 0 | 1;
  submission_exists: boolean;
  build_ok: boolean;
  checks_passed: number;
  checks_total: number;
  overall_score: number;
  infra_error: InfraErrorKind | null;
  regrade_inputs_sha256: string;
  timestamp_utc: string;
}

export interface GradingJson {
  schema_version: 1;
  task_id: string | null;
  verifier_mode: "separate" | "workspace";
  pass: 0 | 1;
  submission_exists: boolean;
  build_ok: boolean;
  checks_passed: number;
  checks_total: number;
  overall_score: number;
  infra_error: InfraErrorKind | null;
  regrade_inputs_sha256: string;
  timestamp_utc: string;
  checks: GradingCheckResult[];
  staged_artifacts: StagedArtifact[];
}

export interface RewardBundleResult {
  rewardPath: string;
  gradingPath: string;
  reward: RewardJson;
  grading: GradingJson;
}

export const PARTIAL_CREDIT_WEIGHTS = {
  submission: 0.1,
  build: 0.2,
  checks: 0.7,
} as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_SYMLINK_HOPS = 40;

const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const codeUnitSort = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function validateAndNormalizePattern(raw: string): { normalized: string; isGlob: boolean } {
  if (typeof raw !== "string") throw new DeliverableStageError("deliverable pattern must be a string");
  if (raw.includes("\0")) throw new DeliverableStageError("deliverable pattern contains NUL byte");
  if (raw.includes("\\")) throw new DeliverableStageError("deliverable pattern must use forward slashes: " + JSON.stringify(raw));
  const trimmed = raw.trim();
  if (!trimmed) throw new DeliverableStageError("deliverable pattern must not be empty");
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new DeliverableStageError("deliverable pattern must be relative, not absolute: " + JSON.stringify(raw));
  }
  const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped || stripped === ".") {
    throw new DeliverableStageError("deliverable pattern must name a specific path or glob, not the workspace root: " + JSON.stringify(raw));
  }
  const parts = stripped.split("/");
  for (const part of parts) {
    if (!part || part === ".") throw new DeliverableStageError("deliverable pattern has an empty or dot segment: " + JSON.stringify(raw));
    if (part === "..") throw new DeliverableStageError("deliverable pattern must not traverse parent directories: " + JSON.stringify(raw));
    if (part === ".git") throw new DeliverableStageError("deliverable pattern must not reference .git: " + JSON.stringify(raw));
  }
  return { normalized: parts.join("/"), isGlob: stripped.includes("*") || stripped.includes("?") };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function segmentToRegex(segment: string): RegExp {
  let out = "^";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += escapeRegex(ch);
  }
  return new RegExp(out + "$");
}

function globToRegExp(pattern: string): RegExp {
  const parts = pattern.split("/");
  let out = "^";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "**") {
      if (i === parts.length - 1) out += ".*";
      else out += "(?:.+/)?";
    } else {
      let seg = "";
      for (let j = 0; j < part.length; j++) {
        const ch = part[j]!;
        if (ch === "*") seg += "[^/]*";
        else if (ch === "?") seg += "[^/]";
        else seg += escapeRegex(ch);
      }
      out += seg + (i === parts.length - 1 ? "" : "/");
    }
  }
  return new RegExp(out + "$");
}

function globCouldEnterDir(pattern: string, dirRel: string): boolean {
  const gParts = pattern.split("/");
  const dParts = dirRel.split("/");
  for (let i = 0; i < dParts.length; i++) {
    if (i >= gParts.length) return false;
    const gp = gParts[i]!;
    if (gp === "**") return true;
    if (!segmentToRegex(gp).test(dParts[i]!)) return false;
  }
  // A directory matching the final non-** segment cannot contain deeper matching files unless followed by more segments or **.
  return dParts.length < gParts.length;
}

/**
 * Resolves a relative path inside realSrc while manually checking every intermediate symlink so escaping symlinks,
 * symlinked parent directories, dangling external symlinks, and symlink cycles are always rejected.
 */
function resolveContained(realSrc: string, relParts: readonly string[], hops = 0): { realPath: string; exists: boolean } {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new DeliverableStageError("symlink chain exceeds " + MAX_SYMLINK_HOPS + " hops", "submission");
  }
  const current: string[] = [];
  for (let i = 0; i < relParts.length; i++) {
    const part = relParts[i]!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (current.length === 0) {
        throw new DeliverableStageError("path traversal escapes source directory: " + relParts.join("/"), "submission");
      }
      current.pop();
      continue;
    }
    if (part === ".git") {
      throw new DeliverableStageError("path references forbidden .git directory", "submission");
    }
    current.push(part);
    const candidate = join(realSrc, ...current);
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (!st) {
      const rem = [...current];
      for (let j = i + 1; j < relParts.length; j++) {
        const p = relParts[j]!;
        if (p === "" || p === ".") continue;
        if (p === "..") {
          if (rem.length === 0) {
            throw new DeliverableStageError("path traversal escapes source directory: " + relParts.join("/"), "submission");
          }
          rem.pop();
        } else {
          rem.push(p);
        }
      }
      return { realPath: join(realSrc, ...rem), exists: false };
    }
    if (st.isSymbolicLink()) {
      const target = readlinkSync(candidate);
      const remaining = relParts.slice(i + 1);
      if (isAbsolute(target)) {
        const normTarget = normalize(target);
        if (normTarget !== realSrc && !normTarget.startsWith(realSrc + sep)) {
          throw new DeliverableStageError("symlink escapes source directory: " + current.join("/") + " -> " + target, "submission");
        }
        const insideRel = relative(realSrc, normTarget);
        const nextParts = [...(insideRel ? insideRel.split(sep) : []), ...remaining];
        return resolveContained(realSrc, nextParts, hops + 1);
      }
      const nextParts = [...current.slice(0, -1), ...target.split("/"), ...remaining];
      return resolveContained(realSrc, nextParts, hops + 1);
    }
  }
  const finalPath = join(realSrc, ...current);
  const finalReal = realpathSync(finalPath);
  if (finalReal !== realSrc && !finalReal.startsWith(realSrc + sep)) {
    throw new DeliverableStageError("resolved path escapes source directory: " + relParts.join("/"), "submission");
  }
  return { realPath: finalReal, exists: true };
}

function collectDirectoryFiles(
  realSrc: string,
  dirRel: string,
  dirReal: string,
  out: Map<string, string>,
  visitedDirs: Set<string>,
): number {
  if (visitedDirs.has(dirReal)) {
    throw new DeliverableStageError("directory symlink cycle detected at " + dirRel, "submission");
  }
  visitedDirs.add(dirReal);
  let added = 0;
  try {
    for (const name of readdirSync(dirReal)) {
      if (name === ".git") continue;
      const entryRel = dirRel + "/" + name;
      const resolved = resolveContained(realSrc, entryRel.split("/"));
      if (!resolved.exists) {
        throw new DeliverableStageError("dangling symlink inside deliverable directory: " + entryRel, "submission");
      }
      const st = statSync(resolved.realPath);
      if (st.isDirectory()) {
        added += collectDirectoryFiles(realSrc, entryRel, resolved.realPath, out, visitedDirs);
      } else if (st.isFile()) {
        out.set(entryRel, resolved.realPath);
        added++;
      } else {
        throw new DeliverableStageError("unsupported non-regular file inside deliverable directory: " + entryRel, "submission");
      }
    }
  } finally {
    visitedDirs.delete(dirReal);
  }
  return added;
}

function collectGlobMatches(
  realSrc: string,
  pattern: string,
  re: RegExp,
  dirRel: string,
  dirReal: string,
  out: Map<string, string>,
  visitedDirs: Set<string>,
): number {
  if (visitedDirs.has(dirReal)) {
    throw new DeliverableStageError("directory symlink cycle detected while matching " + pattern, "submission");
  }
  visitedDirs.add(dirReal);
  let matched = 0;
  try {
    for (const name of readdirSync(dirReal)) {
      if (name === ".git") continue;
      const entryRel = dirRel ? dirRel + "/" + name : name;
      const isDirectMatch = re.test(entryRel);
      const canEnter = globCouldEnterDir(pattern, entryRel);
      if (!isDirectMatch && !canEnter) continue;

      const entryPath = join(dirReal, name);
      const lst = lstatSync(entryPath);
      if (lst.isSymbolicLink()) {
        const resolved = resolveContained(realSrc, entryRel.split("/"));
        if (!resolved.exists) {
          throw new DeliverableStageError("dangling symlink matches deliverable pattern " + pattern + ": " + entryRel, "submission");
        }
        const st = statSync(resolved.realPath);
        if (st.isFile() && isDirectMatch) {
          out.set(entryRel, resolved.realPath);
          matched++;
        } else if (st.isDirectory() && canEnter) {
          matched += collectGlobMatches(realSrc, pattern, re, entryRel, resolved.realPath, out, visitedDirs);
        } else if (!st.isFile() && !st.isDirectory()) {
          throw new DeliverableStageError("unsupported non-regular deliverable: " + entryRel, "submission");
        }
        continue;
      }
      if (lst.isDirectory()) {
        if (canEnter) {
          matched += collectGlobMatches(realSrc, pattern, re, entryRel, entryPath, out, visitedDirs);
        }
      } else if (lst.isFile()) {
        if (isDirectMatch) {
          out.set(entryRel, entryPath);
          matched++;
        }
      } else if (isDirectMatch) {
        throw new DeliverableStageError("unsupported non-regular deliverable: " + entryRel, "submission");
      }
    }
  } finally {
    visitedDirs.delete(dirReal);
  }
  return matched;
}

/**
 * Stages only explicitly declared deliverable paths or globs from srcDir into a clean verifier staging directory dstDir.
 * Refuses path traversal, absolute paths, .git references, non-regular files, and any symlink escaping srcDir.
 * Computes a SHA-256 digest for each staged artifact plus an aggregate regrade_inputs_sha256 digest.
 */
export function stageSeparateDeliverables(
  srcDir: string,
  dstDir: string,
  globsOrPaths: readonly string[],
  opts: StageDeliverablesOptions = {},
): StagedDeliverablesResult {
  if (!Array.isArray(globsOrPaths) || globsOrPaths.length === 0) {
    throw new DeliverableStageError("globsOrPaths must declare at least one deliverable path or glob");
  }
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_STAGED_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_STAGED_TOTAL_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new DeliverableStageError("maxFileBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new DeliverableStageError("maxTotalBytes must be a positive integer");
  }
  const srcStat = lstatSync(srcDir, { throwIfNoEntry: false });
  if (!srcStat) throw new DeliverableStageError("source directory does not exist: " + srcDir);
  const realSrc = realpathSync(srcDir);
  if (!statSync(realSrc).isDirectory()) {
    throw new DeliverableStageError("source path is not a directory: " + srcDir);
  }

  const absDst = resolve(dstDir);
  if (absDst === realSrc || absDst.startsWith(realSrc + sep) || realSrc.startsWith(absDst + sep)) {
    throw new DeliverableStageError("staging destination must not overlap source directory");
  }
  const existingDst = lstatSync(absDst, { throwIfNoEntry: false });
  if (existingDst) {
    if (existingDst.isSymbolicLink() || !existingDst.isDirectory()) {
      throw new DeliverableStageError("staging destination must be a real directory, not a file or symlink: " + dstDir);
    }
  } else {
    mkdirSync(absDst, { recursive: true });
  }
  const realDst = realpathSync(absDst);
  if (realDst === realSrc || realDst.startsWith(realSrc + sep) || realSrc.startsWith(realDst + sep)) {
    throw new DeliverableStageError("resolved staging destination must not overlap source directory");
  }
  if (readdirSync(realDst).length > 0) {
    throw new DeliverableStageError("staging destination must be empty: " + dstDir);
  }

  const parsed = globsOrPaths.map((raw) => ({ raw, ...validateAndNormalizePattern(raw) }));
  const matchedFiles = new Map<string, string>();
  const missing: string[] = [];

  for (const item of parsed) {
    if (!item.isGlob) {
      const resolved = resolveContained(realSrc, item.normalized.split("/"));
      if (!resolved.exists) {
        missing.push(item.raw);
        continue;
      }
      const st = statSync(resolved.realPath);
      if (st.isFile()) {
        matchedFiles.set(item.normalized, resolved.realPath);
      } else if (st.isDirectory()) {
        const count = collectDirectoryFiles(realSrc, item.normalized, resolved.realPath, matchedFiles, new Set());
        if (count === 0) missing.push(item.raw);
      } else {
        throw new DeliverableStageError("unsupported non-regular deliverable: " + item.normalized, "submission");
      }
    } else {
      const re = globToRegExp(item.normalized);
      const count = collectGlobMatches(realSrc, item.normalized, re, "", realSrc, matchedFiles, new Set());
      if (count === 0) missing.push(item.raw);
    }
  }

  const sortedPaths = [...matchedFiles.keys()].sort(codeUnitSort);
  const artifacts: StagedArtifact[] = [];
  let totalBytes = 0;

  for (const relPath of sortedPaths) {
    const sourceReal = matchedFiles.get(relPath)!;
    const srcFileStat = statSync(sourceReal);
    if (!srcFileStat.isFile()) {
      throw new DeliverableStageError("unsupported non-regular deliverable: " + relPath, "submission");
    }
    if (srcFileStat.size > maxFileBytes) {
      throw new DeliverableStageError(
        "deliverable " + relPath + " (" + srcFileStat.size + " bytes) exceeds maxFileBytes (" + maxFileBytes + ")",
        "submission",
      );
    }
    if (totalBytes + srcFileStat.size > maxTotalBytes) {
      throw new DeliverableStageError(
        "staged deliverables exceed maxTotalBytes (" + maxTotalBytes + ") at " + relPath,
        "submission",
      );
    }
    const buf = readFileSync(sourceReal);
    if (buf.length > maxFileBytes || totalBytes + buf.length > maxTotalBytes) {
      throw new DeliverableStageError("deliverable size grew past staging limit at " + relPath, "submission");
    }
    const targetPath = resolve(realDst, relPath);
    if (!targetPath.startsWith(realDst + sep)) {
      throw new DeliverableStageError("staged path escapes destination directory: " + relPath);
    }
    const preservedMode = 0o644 | (srcFileStat.mode & 0o111);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, buf, { mode: preservedMode });
    chmodSync(targetPath, preservedMode);
    const digest = sha256Hex(buf);
    totalBytes += buf.length;
    artifacts.push({ path: relPath, sha256: digest, bytes: buf.length, mode: preservedMode });
  }

  const manifestText = artifacts
    .map((a) => a.sha256 + "  " + (a.mode ?? 0o644).toString(8).padStart(4, "0") + "  " + a.path + "\n")
    .join("");
  const regradeInputsSha256 = sha256Hex(manifestText);

  return {
    src_dir: realSrc,
    dst_dir: realDst,
    declared: [...globsOrPaths],
    artifacts,
    missing,
    submission_exists: artifacts.length > 0,
    total_bytes: totalBytes,
    regrade_inputs_sha256: regradeInputsSha256,
  };
}

function roundScore(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

/**
 * Validates inputs and computes Harbor-compatible reward.json and grading.json payloads.
 * Enforces strict binary pass (0/1) invariants alongside multi-channel partial credit.
 */
export function computeReward(input: RewardBundleInput): { reward: RewardJson; grading: GradingJson } {
  if (typeof input.submission_exists !== "boolean") {
    throw new Error("submission_exists must be a boolean");
  }
  if (typeof input.build_ok !== "boolean") {
    throw new Error("build_ok must be a boolean");
  }
  if (typeof input.regrade_inputs_sha256 !== "string" || !SHA256_HEX_RE.test(input.regrade_inputs_sha256)) {
    throw new Error("regrade_inputs_sha256 must be a 64-character lowercase hex SHA-256 digest");
  }

  const infraError = input.infra_error ?? null;
  if (infraError !== null && !isInfraErrorKind(infraError)) {
    throw new Error("invalid infra_error kind: " + String(infraError));
  }

  const timestampUtc = input.timestamp_utc ?? new Date().toISOString();
  if (typeof timestampUtc !== "string" || !timestampUtc.endsWith("Z") || !Number.isFinite(Date.parse(timestampUtc))) {
    throw new Error("timestamp_utc must be a valid ISO-8601 UTC timestamp ending in Z");
  }

  const checks: GradingCheckResult[] = [];
  if (input.checks !== undefined) {
    for (const c of input.checks) {
      if (!c || typeof c.id !== "string" || !c.id.trim()) {
        throw new Error("each grading check must have a non-empty string id");
      }
      if (typeof c.passed !== "boolean") {
        throw new Error("check " + c.id + " must have a boolean passed flag");
      }
      if (c.weight !== undefined && (!Number.isFinite(c.weight) || c.weight <= 0)) {
        throw new Error("check " + c.id + " weight must be a finite positive number");
      }
      checks.push({ ...c });
    }
  }

  const derivedTotal = input.checks !== undefined ? checks.length : (input.checks_total ?? 0);
  const derivedPassed = input.checks !== undefined ? checks.filter((c) => c.passed).length : (input.checks_passed ?? 0);

  if (input.checks !== undefined) {
    if (input.checks_total !== undefined && input.checks_total !== derivedTotal) {
      throw new Error("checks_total (" + input.checks_total + ") does not match checks.length (" + derivedTotal + ")");
    }
    if (input.checks_passed !== undefined && input.checks_passed !== derivedPassed) {
      throw new Error("checks_passed (" + input.checks_passed + ") does not match passed check count (" + derivedPassed + ")");
    }
  }

  if (!Number.isSafeInteger(derivedTotal) || derivedTotal < 0) {
    throw new Error("checks_total must be a non-negative integer");
  }
  if (!Number.isSafeInteger(derivedPassed) || derivedPassed < 0 || derivedPassed > derivedTotal) {
    throw new Error("checks_passed must be an integer between 0 and checks_total");
  }

  const allChecksPassed = derivedTotal === 0 ? true : derivedPassed === derivedTotal;
  const eligibleToPass = infraError === null && input.submission_exists && input.build_ok && allChecksPassed;

  let pass: 0 | 1;
  if (input.pass === undefined) {
    pass = eligibleToPass ? 1 : 0;
  } else {
    const requestedPass = input.pass === true || input.pass === 1 ? 1 : input.pass === false || input.pass === 0 ? 0 : null;
    if (requestedPass === null) throw new Error("pass must be boolean or 0/1");
    if (requestedPass === 1 && !eligibleToPass) {
      throw new Error("cannot record pass=1 when infra_error is set, submission_exists is false, build_ok is false, or checks failed");
    }
    pass = requestedPass;
  }

  let overallScore: number;
  if (input.overall_score !== undefined) {
    if (!Number.isFinite(input.overall_score) || input.overall_score < 0 || input.overall_score > 1) {
      throw new Error("overall_score must be a finite number between 0 and 1");
    }
    if (infraError !== null && input.overall_score > 0) {
      throw new Error("overall_score must be 0 when infra_error is set");
    }
    overallScore = roundScore(input.overall_score);
  } else if (infraError !== null || !input.submission_exists) {
    overallScore = 0;
  } else if (derivedTotal === 0) {
    overallScore = input.build_ok ? 1 : PARTIAL_CREDIT_WEIGHTS.submission;
  } else {
    let checkRatio: number;
    if (checks.length > 0 && checks.some((c) => c.weight !== undefined)) {
      const totalWeight = checks.reduce((sum, c) => sum + (c.weight ?? 1), 0);
      const passedWeight = checks.reduce((sum, c) => sum + (c.passed ? (c.weight ?? 1) : 0), 0);
      checkRatio = totalWeight > 0 ? passedWeight / totalWeight : 0;
    } else {
      checkRatio = derivedPassed / derivedTotal;
    }
    overallScore = roundScore(
      PARTIAL_CREDIT_WEIGHTS.submission +
        (input.build_ok ? PARTIAL_CREDIT_WEIGHTS.build : 0) +
        PARTIAL_CREDIT_WEIGHTS.checks * checkRatio,
    );
  }

  const reward: RewardJson = {
    schema_version: 1,
    reward: pass,
    pass,
    submission_exists: input.submission_exists,
    build_ok: input.build_ok,
    checks_passed: derivedPassed,
    checks_total: derivedTotal,
    overall_score: overallScore,
    infra_error: infraError,
    regrade_inputs_sha256: input.regrade_inputs_sha256,
    timestamp_utc: timestampUtc,
  };

  const grading: GradingJson = {
    schema_version: 1,
    task_id: input.task_id ?? null,
    verifier_mode: input.verifier_mode ?? "separate",
    pass,
    submission_exists: input.submission_exists,
    build_ok: input.build_ok,
    checks_passed: derivedPassed,
    checks_total: derivedTotal,
    overall_score: overallScore,
    infra_error: infraError,
    regrade_inputs_sha256: input.regrade_inputs_sha256,
    timestamp_utc: timestampUtc,
    checks,
    staged_artifacts: input.staged_artifacts ? input.staged_artifacts.map((a) => ({ ...a })) : [],
  };

  return { reward, grading };
}

/**
 * Emits Harbor-compatible reward.json and grading.json into dir.
 */
function writeFileExclusiveAtomic(targetPath: string, content: string): void {
  const tmpPath = targetPath + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  try {
    writeFileSync(tmpPath, content, { flag: "wx" });
    // Hard-linking from a freshly written temp file publishes atomically and fails with EEXIST if targetPath already exists.
    linkSync(tmpPath, targetPath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {}
  }
}

export function writeRewardBundle(dir: string, input: RewardBundleInput): RewardBundleResult {
  const { reward, grading } = computeReward(input);
  mkdirSync(dir, { recursive: true });
  const rewardPath = join(dir, "reward.json");
  const gradingPath = join(dir, "grading.json");
  if (existsSync(gradingPath) || existsSync(rewardPath)) {
    throw new Error("reward bundle already exists in " + dir + "; write each bundle to a fresh directory");
  }
  // Publish grading.json exclusively before reward.json so concurrent writers or crash-restarts never leave mismatched pairs.
  writeFileExclusiveAtomic(gradingPath, JSON.stringify(grading, null, 2) + "\n");
  try {
    writeFileExclusiveAtomic(rewardPath, JSON.stringify(reward, null, 2) + "\n");
  } catch (err) {
    try {
      rmSync(gradingPath, { force: true });
    } catch {}
    throw err;
  }
  return { rewardPath, gradingPath, reward, grading };
}
