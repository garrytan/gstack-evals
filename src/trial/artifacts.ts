// Bun-native zstd-compressed, deterministically bounded trial artifacts.
// Uses Bun 1.4.4 built-in Bun.zstdCompressSync / Bun.zstdDecompressSync together with node:zlib
// bounded zstdDecompressSync (maxOutputLength) so docker/trial.Dockerfile stays untouched and
// recipeHash() does not change. Fails explicitly when native zstd is unavailable or when a .zst
// file is corrupt or exceeds its decompression ceiling (never silently falling back to stale plaintext).
//
// Heavy trial artifacts (transcripts, tool traces, offering telemetry, wire logs, Codex rollouts)
// are compressed at trial close into sibling *.jsonl.zst / *.tar.zst files without renaming or
// clipping live transcript.ndjson, live tool outputs returned to the agent, verdict inputs, or
// proxy recovery journals.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { zstdDecompressSync as zlibZstdDecompressSync } from "node:zlib";
import type { TrialArtifacts } from "../types.ts";

export type { TrialArtifacts };

export const ZSTD_MAGIC = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]);
export const DEFAULT_ZSTD_LEVEL = 3;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_DECOMPRESS_BYTES = 64 * 1024 * 1024;

/** Canonical filenames of zstd-compressed trial artifacts written by compressTrialArtifacts. */
export const KNOWN_TRIAL_ZSTD_ARTIFACTS: ReadonlySet<string> = new Set([
  "transcript.jsonl.zst",
  "tool-trace.jsonl.zst",
  "offering.jsonl.zst",
  "wire.jsonl.zst",
  "cli-stderr.log.zst",
  "codex-sessions.tar.zst",
]);

export const MAX_TOOL_OUTPUT_BYTES_ENV = "GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES";
export const ARTIFACT_MAX_BYTES_ENV = "GSTACK_EVALS_ARTIFACT_MAX_BYTES";

export type ArtifactErrorCode = "ZSTD_UNAVAILABLE" | "ZSTD_CORRUPT" | "ZSTD_TOO_LARGE" | "ARTIFACT_INVALID" | "TAR_INVALID";

export class ArtifactError extends Error {
  constructor(
    readonly code: ArtifactErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ArtifactError";
  }
}

export interface ZstdRuntime {
  compressSync?: (data: Uint8Array, options?: { level?: number }) => Uint8Array;
  decompressSync?: (data: Uint8Array) => Uint8Array;
  boundedDecompressSync?: (data: Uint8Array, options: { maxOutputLength: number }) => Uint8Array;
}

export interface TruncatedBlobMarker {
  truncated: true;
  original_bytes: number;
  sha256: string;
  preview?: string;
}

export interface ArtifactBoundsConfig {
  /** Compress heavy trial artifacts into sibling .zst/.tar.zst files at trial close (default true). */
  compress?: boolean;
  /** Zstd compression level 1..22 (default 3). */
  zstdLevel?: number;
  /** Maximum captured byte length for a single tool output or wire body blob (default 256 KiB). */
  maxToolOutputBytes?: number;
  /** Maximum uncompressed spill ceiling across a trial's captured artifacts (default 32 MiB). */
  artifactMaxBytes?: number;
  /** Optional UTF-8 preview bytes retained inside a TruncatedBlobMarker (default 0). */
  previewBytes?: number;
}

export interface ResolvedArtifactBounds {
  compress: boolean;
  zstdLevel: number;
  maxToolOutputBytes: number;
  artifactMaxBytes: number;
  previewBytes: number;
}

/** Custody-safe trial artifact receipt (sizes and digest only; no file paths or sealed text). */
export interface ArtifactReceipt {
  artifact_bytes_raw: number;
  artifact_bytes_compressed: number;
  artifact_sha256: string;
  truncated_blobs: number;
  spill_truncated: boolean;
  max_tool_output_bytes: number;
  artifact_max_bytes: number;
  zstd_level: number;
}

export interface CompressedArtifactEntry {
  relPath: string;
  sourcePath: string;
  destPath: string;
  raw_bytes: number;
  compressed_bytes: number;
  sha256: string;
  truncated_blobs: number;
  spill_truncated: boolean;
}

export interface TrialArtifactsResult {
  receipt: ArtifactReceipt;
  entries: CompressedArtifactEntry[];
}

function defaultRuntime(): ZstdRuntime {
  const bunObj = typeof Bun !== "undefined" ? (Bun as unknown as Record<string, unknown>) : undefined;
  return {
    compressSync: typeof bunObj?.zstdCompressSync === "function" ? (d, o) => Bun.zstdCompressSync(d, o) : undefined,
    decompressSync: typeof bunObj?.zstdDecompressSync === "function" ? (d) => Bun.zstdDecompressSync(d) : undefined,
    boundedDecompressSync: typeof zlibZstdDecompressSync === "function" ? (d, o) => new Uint8Array(zlibZstdDecompressSync(d, o)) : undefined,
  };
}

function parsePositiveIntEnv(env: Record<string, string | undefined>, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new ArtifactError("ARTIFACT_INVALID", name + " must be a positive integer, got " + JSON.stringify(raw));
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ArtifactError("ARTIFACT_INVALID", name + " must be a safe positive integer");
  }
  return n;
}

/** Resolves artifact bounds from explicit options, environment variables, and defaults. */
export function resolveArtifactBounds(
  opts: ArtifactBoundsConfig = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedArtifactBounds {
  const maxToolOutputBytes = opts.maxToolOutputBytes ?? parsePositiveIntEnv(env, MAX_TOOL_OUTPUT_BYTES_ENV) ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES;
  const artifactMaxBytes = opts.artifactMaxBytes ?? parsePositiveIntEnv(env, ARTIFACT_MAX_BYTES_ENV) ?? DEFAULT_ARTIFACT_MAX_BYTES;
  const zstdLevel = opts.zstdLevel ?? DEFAULT_ZSTD_LEVEL;
  const previewBytes = opts.previewBytes ?? 0;
  if (!Number.isSafeInteger(maxToolOutputBytes) || maxToolOutputBytes < 1) {
    throw new ArtifactError("ARTIFACT_INVALID", "maxToolOutputBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(artifactMaxBytes) || artifactMaxBytes < 1) {
    throw new ArtifactError("ARTIFACT_INVALID", "artifactMaxBytes must be a positive integer");
  }
  if (!Number.isInteger(zstdLevel) || zstdLevel < 1 || zstdLevel > 22) {
    throw new ArtifactError("ARTIFACT_INVALID", "zstdLevel must be an integer between 1 and 22");
  }
  if (!Number.isSafeInteger(previewBytes) || previewBytes < 0) {
    throw new ArtifactError("ARTIFACT_INVALID", "previewBytes must be a non-negative integer");
  }
  return {
    compress: opts.compress !== false,
    zstdLevel,
    maxToolOutputBytes,
    artifactMaxBytes,
    previewBytes,
  };
}

/** Checks for the RFC 8878 zstd frame magic bytes (0x28 0xB5 0x2F 0xFD). */
export function isZstdBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === ZSTD_MAGIC[0] &&
    bytes[1] === ZSTD_MAGIC[1] &&
    bytes[2] === ZSTD_MAGIC[2] &&
    bytes[3] === ZSTD_MAGIC[3]
  );
}

/**
 * Parses the RFC 8878 frame header to read the declared Frame_Content_Size when present.
 * Returns null if the frame omits Frame_Content_Size, or "truncated" if the header is cut short.
 */
export function declaredZstdContentSize(bytes: Uint8Array): bigint | null | "truncated" {
  if (!isZstdBytes(bytes) || bytes.byteLength < 5) return "truncated";
  const fhd = bytes[4]!;
  const fcsFlag = (fhd >> 6) & 0x3;
  const singleSegment = (fhd >> 5) & 0x1;
  const didFlag = fhd & 0x3;
  const didSize = didFlag === 0 ? 0 : didFlag === 1 ? 1 : didFlag === 2 ? 2 : 4;
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  let offset = 5;
  if (singleSegment === 0) offset += 1;
  offset += didSize;
  if (bytes.byteLength < offset + fcsSize) return "truncated";
  if (fcsSize === 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (fcsSize === 1) return BigInt(view.getUint8(offset));
  if (fcsSize === 2) return BigInt(view.getUint16(offset, true) + 256);
  if (fcsSize === 4) return BigInt(view.getUint32(offset, true));
  return view.getBigUint64(offset, true);
}

/** Verifies native zstd support is available in this runtime; throws ZSTD_UNAVAILABLE otherwise. */
export function assertNativeZstd(runtime: ZstdRuntime = defaultRuntime()): void {
  if (typeof runtime.compressSync !== "function" || typeof runtime.decompressSync !== "function" || typeof runtime.boundedDecompressSync !== "function") {
    throw new ArtifactError("ZSTD_UNAVAILABLE", "native Bun/node:zlib zstd compression and bounded decompression are unavailable in this runtime");
  }
}

/** Compresses bytes or UTF-8 text with Bun native zstd at the given level (default 3). */
export function zstdCompress(
  data: Uint8Array | string,
  level = DEFAULT_ZSTD_LEVEL,
  runtime: ZstdRuntime = defaultRuntime(),
): Uint8Array {
  assertNativeZstd(runtime);
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new ArtifactError("ARTIFACT_INVALID", "zstd level must be an integer between 1 and 22");
  }
  const input = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  try {
    return new Uint8Array(runtime.compressSync!(input, { level }));
  } catch (error) {
    throw new ArtifactError("ZSTD_CORRUPT", "zstd compression failed: " + (error instanceof Error ? error.message : String(error)));
  }
}

/**
 * Strictly decompresses zstd bytes with a hard maxOutputLength bound.
 * Validates magic bytes, declared RFC 8878 content size, streaming bounded decompression
 * (node:zlib maxOutputLength), and full frame completeness (Bun.zstdDecompressSync) so truncated
 * frames, trailing garbage, and decompression bombs all fail explicitly.
 */
export function zstdDecompress(
  bytes: Uint8Array,
  opts: { maxOutputLength?: number; runtime?: ZstdRuntime } = {},
): Uint8Array {
  const runtime = opts.runtime ?? defaultRuntime();
  assertNativeZstd(runtime);
  const maxOutputLength = opts.maxOutputLength ?? DEFAULT_MAX_DECOMPRESS_BYTES;
  if (!Number.isSafeInteger(maxOutputLength) || maxOutputLength < 1) {
    throw new ArtifactError("ARTIFACT_INVALID", "maxOutputLength must be a positive integer");
  }
  if (!isZstdBytes(bytes)) {
    throw new ArtifactError("ZSTD_CORRUPT", "input does not start with zstd magic bytes (28 b5 2f fd)");
  }
  const declared = declaredZstdContentSize(bytes);
  if (declared === "truncated") {
    throw new ArtifactError("ZSTD_CORRUPT", "zstd frame header is truncated");
  }
  if (declared !== null && declared > BigInt(maxOutputLength)) {
    throw new ArtifactError("ZSTD_TOO_LARGE", "zstd frame declares " + declared.toString() + " uncompressed bytes, exceeding limit " + maxOutputLength);
  }
  let bounded: Uint8Array;
  try {
    bounded = runtime.boundedDecompressSync!(bytes, { maxOutputLength });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const msg = error instanceof Error ? error.message : String(error);
    if (code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|too large/i.test(msg)) {
      throw new ArtifactError("ZSTD_TOO_LARGE", "zstd payload exceeds maxOutputLength (" + maxOutputLength + " bytes)");
    }
    throw new ArtifactError("ZSTD_CORRUPT", "zstd decompression failed: " + msg);
  }
  if (bounded.byteLength > maxOutputLength) {
    throw new ArtifactError("ZSTD_TOO_LARGE", "zstd payload decoded to " + bounded.byteLength + " bytes, exceeding limit " + maxOutputLength);
  }
  let verified: Uint8Array;
  try {
    verified = new Uint8Array(runtime.decompressSync!(bytes));
  } catch (error) {
    throw new ArtifactError("ZSTD_CORRUPT", "zstd frame verification failed: " + (error instanceof Error ? error.message : String(error)));
  }
  if (verified.byteLength > maxOutputLength) {
    throw new ArtifactError("ZSTD_TOO_LARGE", "zstd payload decoded to " + verified.byteLength + " bytes, exceeding limit " + maxOutputLength);
  }
  if (verified.byteLength !== bounded.byteLength) {
    throw new ArtifactError("ZSTD_CORRUPT", "zstd frame length mismatch between bounded (" + bounded.byteLength + ") and verified (" + verified.byteLength + ") decoders");
  }
  return verified;
}

function readFileRaw(filePath: string, noFollow: boolean, maxRawBytes: number): Uint8Array {
  if (noFollow) {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new ArtifactError("ARTIFACT_INVALID", "refusing non-regular file or symlink: " + filePath);
    }
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) throw new ArtifactError("ARTIFACT_INVALID", "refusing non-regular file: " + filePath);
      if (fst.size > maxRawBytes) {
        throw new ArtifactError("ZSTD_TOO_LARGE", "artifact file " + filePath + " is " + fst.size + " bytes, exceeding limit " + maxRawBytes);
      }
      const buf = new Uint8Array(fst.size);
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
  const st = lstatSync(filePath);
  if (st.size > maxRawBytes) {
    throw new ArtifactError("ZSTD_TOO_LARGE", "artifact file " + filePath + " is " + st.size + " bytes, exceeding limit " + maxRawBytes);
  }
  return new Uint8Array(readFileSync(filePath));
}

/** Returns compressed sibling candidates for an uncompressed artifact path, in lookup order. */
export function compressedSiblingPaths(filePath: string): string[] {
  if (filePath.endsWith(".zst")) return [filePath];
  const out = [filePath + ".zst"];
  if (filePath.endsWith(".ndjson")) out.push(filePath.slice(0, -".ndjson".length) + ".jsonl.zst");
  return out;
}

/**
 * Transparently reads a trial artifact (legacy uncompressed .jsonl/.ndjson OR zstd-compressed .zst).
 * Detects zstd by magic bytes (0x28 0xB5 0x2F 0xFD), enforces bounded maxOutputLength decompression,
 * and fails explicitly on any corrupt .zst file (never silently falling back to stale plaintext).
 */
export function readArtifactBytes(
  filePath: string,
  opts: { maxOutputLength?: number; noFollow?: boolean; preferCompressed?: boolean; runtime?: ZstdRuntime } = {},
): Uint8Array {
  const maxOutputLength = opts.maxOutputLength ?? DEFAULT_MAX_DECOMPRESS_BYTES;
  const noFollow = opts.noFollow ?? false;
  const preferCompressed = opts.preferCompressed !== false;
  const runtime = opts.runtime ?? defaultRuntime();

  const maxCompressedBytes = Math.max(maxOutputLength + 65_536, maxOutputLength * 2);

  if (filePath.endsWith(".zst")) {
    const raw = readFileRaw(filePath, noFollow, maxCompressedBytes);
    return zstdDecompress(raw, { maxOutputLength, runtime });
  }

  if (preferCompressed) {
    for (const candidate of compressedSiblingPaths(filePath)) {
      if (existsSync(candidate)) {
        const raw = readFileRaw(candidate, noFollow, maxCompressedBytes);
        return zstdDecompress(raw, { maxOutputLength, runtime });
      }
    }
  }

  const raw = readFileRaw(filePath, noFollow, maxCompressedBytes);
  if (isZstdBytes(raw)) {
    return zstdDecompress(raw, { maxOutputLength, runtime });
  }
  if (raw.byteLength > maxOutputLength) {
    throw new ArtifactError("ZSTD_TOO_LARGE", "artifact exceeds maxOutputLength (" + maxOutputLength + " bytes)");
  }
  return raw;
}

/** Transparently reads a UTF-8 text artifact (uncompressed or .zst). */
export function readArtifactText(
  filePath: string,
  opts: { maxOutputLength?: number; noFollow?: boolean; preferCompressed?: boolean; runtime?: ZstdRuntime } = {},
): string {
  return Buffer.from(readArtifactBytes(filePath, opts)).toString("utf8");
}

/** Transparently reads and parses a JSONL / NDJSON artifact (uncompressed or .zst). */
export function readArtifactJsonl<T = unknown>(
  filePath: string,
  opts: { maxOutputLength?: number; noFollow?: boolean; preferCompressed?: boolean; runtime?: ZstdRuntime } = {},
): T[] {
  const text = readArtifactText(filePath, opts);
  const out: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as T);
  }
  return out;
}

/**
 * Deterministic UTF-8 byte-boundary truncation: returns a valid UTF-8 prefix whose byte length is
 * at most maxBytes without splitting multi-byte UTF-8 sequences.
 */
export function sliceUtf8Bytes(bytes: Uint8Array, maxBytes: number): string {
  if (maxBytes <= 0 || bytes.byteLength === 0) return "";
  if (bytes.byteLength <= maxBytes) return Buffer.from(bytes).toString("utf8");
  let lead = maxBytes - 1;
  while (lead > 0 && lead > maxBytes - 4 && (bytes[lead]! & 0xc0) === 0x80) lead--;
  const b = bytes[lead]!;
  let charLen = 1;
  if ((b & 0x80) === 0x00) charLen = 1;
  else if ((b & 0xe0) === 0xc0) charLen = 2;
  else if ((b & 0xf0) === 0xe0) charLen = 3;
  else if ((b & 0xf8) === 0xf0) charLen = 4;
  else return Buffer.from(bytes.subarray(0, lead)).toString("utf8");
  const end = lead + charLen <= maxBytes ? maxBytes : lead;
  return Buffer.from(bytes.subarray(0, end)).toString("utf8");
}

/**
 * Bounds a single captured blob (tool output or wire body) at maxBytes (default 256 KiB).
 * Hashes the complete original blob (sha256, original_bytes) BEFORE any truncation and replaces
 * oversized blobs with { truncated: true, original_bytes, sha256 }.
 */
export function boundBlob(
  value: string | Uint8Array,
  maxBytes = DEFAULT_MAX_TOOL_OUTPUT_BYTES,
  opts: { previewBytes?: number } = {},
): string | TruncatedBlobMarker {
  const raw = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  if (raw.byteLength <= maxBytes) {
    return typeof value === "string" ? value : raw.toString("utf8");
  }
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const previewBytes = opts.previewBytes ?? 0;
  return {
    truncated: true,
    original_bytes: raw.byteLength,
    sha256,
    ...(previewBytes > 0 ? { preview: sliceUtf8Bytes(raw, Math.min(previewBytes, maxBytes)) } : {}),
  };
}

/**
 * Pure non-mutating deep clone that replaces every oversized string or binary blob (> maxToolOutputBytes)
 * with { truncated: true, original_bytes, sha256 } BEFORE JSONL serialization so lines never tear
 * and live tool outputs / verdict inputs are never modified.
 */
export function boundJsonValue(
  value: unknown,
  maxToolOutputBytes = DEFAULT_MAX_TOOL_OUTPUT_BYTES,
  opts: { previewBytes?: number } = {},
): { value: unknown; truncatedBlobs: number; originalBytesDropped: number } {
  let truncatedBlobs = 0;
  let originalBytesDropped = 0;
  const seen = new WeakSet<object>();

  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const len = Buffer.byteLength(v, "utf8");
      if (len <= maxToolOutputBytes) return v;
      truncatedBlobs++;
      originalBytesDropped += len;
      return boundBlob(v, maxToolOutputBytes, opts);
    }
    if (v instanceof Uint8Array) {
      if (v.byteLength <= maxToolOutputBytes) return Buffer.from(v).toString("utf8");
      truncatedBlobs++;
      originalBytesDropped += v.byteLength;
      return boundBlob(v, maxToolOutputBytes, opts);
    }
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return "[Circular]";
    seen.add(v);
    if (Array.isArray(v)) {
      const out = v.map(walk);
      seen.delete(v);
      return out;
    }
    if (isTruncatedBlobMarker(v)) {
      const m = v as TruncatedBlobMarker;
      const out: Record<string, unknown> = {
        truncated: true,
        original_bytes: m.original_bytes,
        sha256: m.sha256,
      };
      if (typeof m.preview === "string") {
        const previewCap = opts.previewBytes !== undefined ? Math.min(opts.previewBytes, maxToolOutputBytes) : maxToolOutputBytes;
        out.preview =
          Buffer.byteLength(m.preview, "utf8") <= previewCap
            ? m.preview
            : sliceUtf8Bytes(Buffer.from(m.preview, "utf8"), previewCap);
      }
      seen.delete(v);
      return out;
    }
    if (isSpillTruncatedMarker(v)) {
      seen.delete(v);
      return { ...(v as Record<string, unknown>) };
    }
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (child === undefined) continue;
      Object.defineProperty(out, k, { value: walk(child), enumerable: true, writable: true, configurable: true });
    }
    seen.delete(v);
    return out;
  };

  return { value: walk(value), truncatedBlobs, originalBytesDropped };
}

/**
 * Bounded JSONL writer for captured tool traces and wire logs.
 * Truncates oversized blobs before serialization so JSONL lines never tear, enforces an
 * uncompressed spill ceiling, and emits one valid summary line if the ceiling is reached.
 */
export class BoundedJsonlWriter {
  private rawBytes = 0;
  private truncatedBlobs = 0;
  private droppedLines = 0;
  private droppedBytes = 0;
  private closed = false;
  private readonly bounds: ResolvedArtifactBounds;

  constructor(
    readonly filePath: string,
    config: ArtifactBoundsConfig = {},
  ) {
    this.bounds = resolveArtifactBounds(config);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, "");
  }

  write(record: unknown): boolean {
    if (this.closed) return false;
    const bounded = boundJsonValue(record, this.bounds.maxToolOutputBytes, { previewBytes: this.bounds.previewBytes });
    const line = JSON.stringify(bounded.value) + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const reserve = this.bounds.artifactMaxBytes >= SPILL_MARKER_RESERVE ? SPILL_MARKER_RESERVE : 0;
    if (this.droppedLines > 0 || this.rawBytes + lineBytes > this.bounds.artifactMaxBytes - reserve) {
      this.droppedLines++;
      this.droppedBytes += lineBytes;
      return false;
    }
    appendFileSync(this.filePath, line);
    this.rawBytes += lineBytes;
    this.truncatedBlobs += bounded.truncatedBlobs;
    return true;
  }

  close(): { rawBytes: number; truncatedBlobs: number; spillTruncated: boolean; droppedLines: number; droppedBytes: number } {
    if (!this.closed) {
      this.closed = true;
      if (this.droppedLines > 0) {
        const marker = formatSpillMarker(this.droppedLines, this.droppedBytes, this.bounds.artifactMaxBytes);
        const markerBytes = Buffer.byteLength(marker, "utf8");
        if (this.rawBytes + markerBytes <= this.bounds.artifactMaxBytes) {
          appendFileSync(this.filePath, marker);
          this.rawBytes += markerBytes;
        }
      }
    }
    return {
      rawBytes: this.rawBytes,
      truncatedBlobs: this.truncatedBlobs,
      spillTruncated: this.droppedLines > 0,
      droppedLines: this.droppedLines,
      droppedBytes: this.droppedBytes,
    };
  }
}

// Deterministic USTAR tar + zstd helpers (zero external tar binary required).

const TAR_BLOCK = 512;

function isSafeTarPath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function splitTarPath(rel: string): { name: string; prefix: string } {
  const bytes = Buffer.from(rel, "utf8");
  if (bytes.length <= 100) return { name: rel, prefix: "" };
  const slash = rel.lastIndexOf("/");
  if (slash > 0) {
    const prefix = rel.slice(0, slash);
    const name = rel.slice(slash + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new ArtifactError("TAR_INVALID", "tar entry path exceeds USTAR length limit: " + rel);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  if (oct.length > length - 1) throw new ArtifactError("TAR_INVALID", "tar header octal field overflow: " + value);
  for (let i = 0; i < oct.length; i++) buf[offset + i] = oct.charCodeAt(i);
  buf[offset + length - 1] = 0;
}

function tarHeader(relPath: string, size: number): Uint8Array {
  if (!isSafeTarPath(relPath)) throw new ArtifactError("TAR_INVALID", "unsafe tar path: " + relPath);
  const { name, prefix } = splitTarPath(relPath);
  const h = new Uint8Array(TAR_BLOCK);
  Buffer.from(name, "utf8").copy(h, 0);
  writeOctal(h, 100, 8, 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, 0);
  h.fill(0x20, 148, 156);
  h[156] = 0x30; // '0' regular file
  Buffer.from("ustar\0", "ascii").copy(h, 257);
  Buffer.from("00", "ascii").copy(h, 263);
  if (prefix) Buffer.from(prefix, "utf8").copy(h, 345);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += h[i]!;
  const chk = sum.toString(8).padStart(6, "0");
  for (let i = 0; i < 6; i++) h[148 + i] = chk.charCodeAt(i);
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

function readNullString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(offset, end)).toString("utf8");
}

/** Packs entries into a deterministic USTAR tar archive compressed with native zstd. */
export function packTarZstd(
  entries: readonly { path: string; content: Uint8Array }[],
  opts: { level?: number; runtime?: ZstdRuntime } = {},
): { rawBytes: number; compressed: Uint8Array; sha256: string } {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const e of sorted) {
    const header = tarHeader(e.path, e.content.byteLength);
    chunks.push(header, e.content);
    total += TAR_BLOCK + e.content.byteLength;
    const rem = e.content.byteLength % TAR_BLOCK;
    if (rem !== 0) {
      const pad = new Uint8Array(TAR_BLOCK - rem);
      chunks.push(pad);
      total += pad.byteLength;
    }
  }
  const eof = new Uint8Array(TAR_BLOCK * 2);
  chunks.push(eof);
  total += eof.byteLength;
  const tar = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    tar.set(c, pos);
    pos += c.byteLength;
  }
  const compressed = zstdCompress(tar, opts.level ?? DEFAULT_ZSTD_LEVEL, opts.runtime);
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  return { rawBytes: tar.byteLength, compressed, sha256 };
}

/** Decompresses and unpacks a USTAR .tar.zst archive with bounded decompression and strict path checks. */
export function unpackTarZstd(
  bytes: Uint8Array,
  opts: { maxOutputLength?: number; runtime?: ZstdRuntime } = {},
): Map<string, Uint8Array> {
  const tar = zstdDecompress(bytes, opts);
  if (tar.byteLength % TAR_BLOCK !== 0) {
    throw new ArtifactError("TAR_INVALID", "tar archive length is not a multiple of 512 bytes");
  }
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + TAR_BLOCK <= tar.byteLength) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    let allZero = true;
    for (let i = 0; i < TAR_BLOCK; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;
    const storedStr = readNullString(header, 148, 8).trim();
    const storedSum = Number.parseInt(storedStr, 8);
    let calcSum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) calcSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (!Number.isFinite(storedSum) || storedSum !== calcSum) {
      throw new ArtifactError("TAR_INVALID", "tar header checksum mismatch");
    }
    const typeFlag = header[156];
    if (typeFlag !== 0 && typeFlag !== 0x30) {
      throw new ArtifactError("TAR_INVALID", "tar archive contains unsupported non-file entry type " + typeFlag);
    }
    const name = readNullString(header, 0, 100);
    const prefix = readNullString(header, 345, 155);
    const fullPath = prefix ? prefix + "/" + name : name;
    if (!isSafeTarPath(fullPath)) throw new ArtifactError("TAR_INVALID", "unsafe path in tar archive: " + fullPath);
    const sizeStr = readNullString(header, 124, 12).trim();
    const size = Number.parseInt(sizeStr, 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.byteLength) {
      throw new ArtifactError("TAR_INVALID", "invalid tar entry size for " + fullPath);
    }
    files.set(fullPath, new Uint8Array(tar.subarray(offset, offset + size)));
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return files;
}

function writeStagedTemp(destPath: string, bytes: Uint8Array): string {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = join(dirname(destPath), ".zst-tmp-" + crypto.randomUUID());
  try {
    writeFileSync(tmp, bytes);
    return tmp;
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function writeAtomic(destPath: string, bytes: Uint8Array): void {
  const tmp = writeStagedTemp(destPath, bytes);
  try {
    renameSync(tmp, destPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

const SPILL_MARKER_RESERVE = 192;

function formatSpillMarker(droppedLines: number, droppedBytes: number, ceilingBytes: number): string {
  return (
    JSON.stringify({
      type: "artifact_spill_truncated",
      truncated: true,
      dropped_lines: droppedLines,
      dropped_bytes: droppedBytes,
      ceiling_bytes: ceilingBytes,
    }) + "\n"
  );
}

function isSpillTruncatedMarker(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  return (
    o.type === "artifact_spill_truncated" &&
    o.truncated === true &&
    typeof o.dropped_lines === "number" &&
    Number.isSafeInteger(o.dropped_lines) &&
    o.dropped_lines >= 0 &&
    typeof o.dropped_bytes === "number" &&
    Number.isSafeInteger(o.dropped_bytes) &&
    o.dropped_bytes >= 0 &&
    typeof o.ceiling_bytes === "number" &&
    Number.isSafeInteger(o.ceiling_bytes) &&
    o.ceiling_bytes >= 0 &&
    keys.every((k) => k === "type" || k === "truncated" || k === "dropped_lines" || k === "dropped_bytes" || k === "ceiling_bytes")
  );
}

function isTruncatedBlobMarker(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (!keys.every((k) => k === "truncated" || k === "original_bytes" || k === "sha256" || k === "preview")) return false;
  if (o.preview !== undefined && typeof o.preview !== "string") return false;
  return (
    o.truncated === true &&
    typeof o.original_bytes === "number" &&
    Number.isSafeInteger(o.original_bytes) &&
    o.original_bytes >= 0 &&
    typeof o.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(o.sha256)
  );
}

function finalizeSpillBoundedLines(
  outLines: string[],
  outLineBytes: number[],
  rawBytes: number,
  droppedLines: number,
  droppedBytes: number,
  remainingCeiling: number,
  ceilingBytes: number,
): { rawBytes: number; droppedLines: number } {
  if (droppedLines <= 0) return { rawBytes, droppedLines };
  let curBytes = rawBytes;
  let curDropped = droppedLines;
  let curDroppedBytes = droppedBytes;
  for (;;) {
    const marker = formatSpillMarker(curDropped, curDroppedBytes, ceilingBytes);
    const markerBytes = Buffer.byteLength(marker, "utf8");
    if (curBytes + markerBytes <= remainingCeiling) {
      outLines.push(marker);
      outLineBytes.push(markerBytes);
      return { rawBytes: curBytes + markerBytes, droppedLines: curDropped };
    }
    if (outLines.length === 0) {
      return { rawBytes: curBytes, droppedLines: curDropped };
    }
    outLines.pop();
    const poppedBytes = outLineBytes.pop()!;
    curBytes -= poppedBytes;
    curDropped++;
    curDroppedBytes += poppedBytes;
  }
}

function countPreTruncatedMarkers(v: unknown): number {
  if (!v || typeof v !== "object") return 0;
  if (Array.isArray(v)) return v.reduce((sum, item) => sum + countPreTruncatedMarkers(item), 0);
  if (isTruncatedBlobMarker(v)) return 1;
  let count = 0;
  for (const child of Object.values(v as Record<string, unknown>)) count += countPreTruncatedMarkers(child);
  return count;
}

/**
 * Streams a single JSONL / NDJSON file into a bounded UTF-8 buffer without buffering unbounded
 * lines in RAM or modifying srcPath. Oversized blobs and oversized lines are hashed before
 * truncation and replaced prior to JSONL serialization so lines never tear, and final rawBytes
 * never exceeds remainingCeiling (including any spill marker).
 */
function streamBoundJsonlFile(
  srcPath: string,
  bounds: ResolvedArtifactBounds,
  remainingCeiling: number,
): { boundedText: string; rawBytes: number; truncatedBlobs: number; spillTruncated: boolean } {
  const outLines: string[] = [];
  const outLineBytes: number[] = [];
  let rawBytes = 0;
  let truncatedBlobs = 0;
  let preSpillTruncated = false;
  let droppedLines = 0;
  let droppedBytes = 0;
  const maxLineParseBytes = Math.min(16 * 1024 * 1024, Math.max(4 * 1024 * 1024, bounds.maxToolOutputBytes * 16));

  const appendSerialized = (serialized: string) => {
    const lineBytes = Buffer.byteLength(serialized, "utf8");
    if (droppedLines > 0 || rawBytes + lineBytes > remainingCeiling) {
      droppedLines++;
      droppedBytes += lineBytes;
      return;
    }
    outLines.push(serialized);
    outLineBytes.push(lineBytes);
    rawBytes += lineBytes;
  };

  const processLine = (rawLine: string) => {
    if (!rawLine.trim()) return;
    let serialized: string;
    try {
      const parsed = JSON.parse(rawLine);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).type === "artifact_spill_truncated" && (parsed as Record<string, unknown>).truncated === true) {
        preSpillTruncated = true;
      }
      const preMarkers = countPreTruncatedMarkers(parsed);
      const bounded = boundJsonValue(parsed, bounds.maxToolOutputBytes, { previewBytes: bounds.previewBytes });
      truncatedBlobs += preMarkers + bounded.truncatedBlobs;
      serialized = JSON.stringify(bounded.value) + "\n";
    } catch {
      const bounded = boundBlob(rawLine, bounds.maxToolOutputBytes, { previewBytes: bounds.previewBytes });
      if (typeof bounded !== "string") {
        truncatedBlobs++;
        serialized = JSON.stringify(bounded) + "\n";
      } else {
        serialized = bounded + "\n";
      }
    }
    appendSerialized(serialized);
  };

  const fd = openSync(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let carryChunks: Buffer[] = [];
    let carryBytes = 0;
    let overflowHasher: ReturnType<typeof createHash> | null = null;
    let previewChunks: Buffer[] = [];
    let previewBytes = 0;
    const previewLimit = Math.min(bounds.previewBytes, bounds.maxToolOutputBytes);

    const addPreview = (buf: Uint8Array) => {
      if (previewLimit <= 0 || previewBytes >= previewLimit || buf.byteLength === 0) return;
      const take = Math.min(buf.byteLength, previewLimit - previewBytes);
      previewChunks.push(Buffer.from(buf.subarray(0, take)));
      previewBytes += take;
    };

    const feedSegment = (seg: Uint8Array) => {
      if (seg.byteLength === 0) return;
      if (overflowHasher) {
        overflowHasher.update(seg);
        addPreview(seg);
        carryBytes += seg.byteLength;
        return;
      }
      if (carryBytes + seg.byteLength > maxLineParseBytes) {
        overflowHasher = createHash("sha256");
        for (const c of carryChunks) {
          overflowHasher.update(c);
          addPreview(c);
        }
        carryChunks = [];
        overflowHasher.update(seg);
        addPreview(seg);
        carryBytes += seg.byteLength;
        return;
      }
      carryChunks.push(Buffer.from(seg));
      carryBytes += seg.byteLength;
    };

    const flushLine = () => {
      if (overflowHasher) {
        const sha256 = overflowHasher.digest("hex");
        const preview = previewLimit > 0 ? sliceUtf8Bytes(Buffer.concat(previewChunks), previewLimit) : "";
        const marker: TruncatedBlobMarker = {
          truncated: true,
          original_bytes: carryBytes,
          sha256,
          ...(previewLimit > 0 ? { preview } : {}),
        };
        truncatedBlobs++;
        overflowHasher = null;
        previewChunks = [];
        previewBytes = 0;
        carryBytes = 0;
        appendSerialized(JSON.stringify(marker) + "\n");
        return;
      }
      if (carryChunks.length === 0) return;
      const lineStr =
        carryChunks.length === 1 ? carryChunks[0]!.toString("utf8") : Buffer.concat(carryChunks).toString("utf8");
      carryChunks = [];
      carryBytes = 0;
      processLine(lineStr);
    };

    for (;;) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      const piece = chunkBuf.subarray(0, n);
      let start = 0;
      for (;;) {
        const nl = piece.indexOf(0x0a, start);
        if (nl < 0) break;
        const slice = piece.subarray(start, nl);
        if (overflowHasher || carryChunks.length > 0) {
          feedSegment(slice);
          flushLine();
        } else if (slice.byteLength > 0) {
          processLine(Buffer.from(slice).toString("utf8"));
        }
        start = nl + 1;
      }
      if (start < piece.length) {
        feedSegment(piece.subarray(start));
      }
    }
    flushLine();
  } finally {
    closeSync(fd);
  }

  const finalized = finalizeSpillBoundedLines(
    outLines,
    outLineBytes,
    rawBytes,
    droppedLines,
    droppedBytes,
    remainingCeiling,
    bounds.artifactMaxBytes,
  );

  return {
    boundedText: outLines.join(""),
    rawBytes: finalized.rawBytes,
    truncatedBlobs,
    spillTruncated: preSpillTruncated || finalized.droppedLines > 0,
  };
}

function stageJsonlFile(
  srcPath: string,
  destPath: string,
  opts: ArtifactBoundsConfig & { relPath?: string; remainingCeiling?: number; runtime?: ZstdRuntime } = {},
): { entry: CompressedArtifactEntry; tmpPath: string } {
  const bounds = resolveArtifactBounds(opts);
  const ceiling = opts.remainingCeiling ?? bounds.artifactMaxBytes;
  const { boundedText, rawBytes, truncatedBlobs, spillTruncated } = streamBoundJsonlFile(srcPath, bounds, ceiling);
  const compressed = zstdCompress(boundedText, bounds.zstdLevel, opts.runtime);
  const tmpPath = writeStagedTemp(destPath, compressed);
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  return {
    tmpPath,
    entry: {
      relPath: opts.relPath ?? destPath,
      sourcePath: srcPath,
      destPath,
      raw_bytes: rawBytes,
      compressed_bytes: compressed.byteLength,
      sha256,
      truncated_blobs: truncatedBlobs,
      spill_truncated: spillTruncated,
    },
  };
}

export function compressJsonlFile(
  srcPath: string,
  destPath: string,
  opts: ArtifactBoundsConfig & { relPath?: string; remainingCeiling?: number; runtime?: ZstdRuntime } = {},
): CompressedArtifactEntry {
  const { entry, tmpPath } = stageJsonlFile(srcPath, destPath, opts);
  try {
    renameSync(tmpPath, destPath);
    return entry;
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function stagePlainLogFile(
  srcPath: string,
  destPath: string,
  relPath: string,
  bounds: ResolvedArtifactBounds,
  remainingCeiling: number,
  runtime?: ZstdRuntime,
): { entry: CompressedArtifactEntry; tmpPath: string } {
  const cap = Math.min(bounds.maxToolOutputBytes, remainingCeiling);
  const previewCap = Math.min(bounds.previewBytes, cap);
  const hasher = createHash("sha256");
  const keptChunks: Buffer[] = [];
  const previewChunks: Buffer[] = [];
  let previewLen = 0;
  let totalBytes = 0;
  let exceeded = false;

  const fd = openSync(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const slice = buf.subarray(0, n);
      hasher.update(slice);
      if (previewCap > 0 && previewLen < previewCap) {
        const take = Math.min(n, previewCap - previewLen);
        previewChunks.push(Buffer.from(slice.subarray(0, take)));
        previewLen += take;
      }
      totalBytes += n;
      if (!exceeded) {
        if (totalBytes > cap) {
          exceeded = true;
          keptChunks.length = 0;
        } else {
          keptChunks.push(Buffer.from(slice));
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  let payload: Uint8Array;
  let truncatedBlobs = 0;
  let spillTruncated = false;
  if (exceeded) {
    truncatedBlobs = 1;
    spillTruncated = totalBytes > remainingCeiling;
    const marker: TruncatedBlobMarker = {
      truncated: true,
      original_bytes: totalBytes,
      sha256: hasher.digest("hex"),
      ...(previewCap > 0 ? { preview: sliceUtf8Bytes(Buffer.concat(previewChunks), previewCap) } : {}),
    };
    const markerBuf = Buffer.from(JSON.stringify(marker) + "\n", "utf8");
    if (markerBuf.byteLength <= remainingCeiling) {
      payload = markerBuf;
    } else {
      payload = new Uint8Array(0);
      spillTruncated = true;
    }
  } else {
    payload = keptChunks.length === 1 ? new Uint8Array(keptChunks[0]!) : new Uint8Array(Buffer.concat(keptChunks));
  }
  const compressed = zstdCompress(payload, bounds.zstdLevel, runtime);
  const tmpPath = writeStagedTemp(destPath, compressed);
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  return {
    tmpPath,
    entry: {
      relPath,
      sourcePath: srcPath,
      destPath,
      raw_bytes: payload.byteLength,
      compressed_bytes: compressed.byteLength,
      sha256,
      truncated_blobs: truncatedBlobs,
      spill_truncated: spillTruncated,
    },
  };
}

function collectRegularFiles(root: string, rel = ""): string[] {
  if (!existsSync(root)) return [];
  const dir = rel ? join(root, rel) : root;
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory() || st.isSymbolicLink()) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = rel ? rel + "/" + name : name;
    const full = join(root, p);
    const est = lstatSync(full, { throwIfNoEntry: false });
    if (!est || est.isSymbolicLink()) continue;
    if (est.isDirectory()) out.push(...collectRegularFiles(root, p));
    else if (est.isFile()) out.push(p);
  }
  return out;
}

/** Computes a deterministic, path-free SHA-256 digest over compressed trial artifact entries. */
export function computeArtifactsDigest(entries: readonly Pick<CompressedArtifactEntry, "relPath" | "compressed_bytes" | "sha256">[]): string {
  const sorted = [...entries].sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (sorted.length === 0) return createHash("sha256").update("").digest("hex");
  if (sorted.length === 1) return sorted[0]!.sha256;
  const manifest = "gstack-evals.artifacts/1\n" + sorted.map((e) => e.compressed_bytes + ":" + e.sha256 + "\n").join("");
  return createHash("sha256").update(manifest).digest("hex");
}

/**
 * Compresses heavy trial artifacts at trial close into sibling *.jsonl.zst / *.log.zst / *.tar.zst
 * files while keeping live transcript.ndjson and other live files untouched. Enforces a shared
 * per-trial uncompressed spill ceiling across all captured artifacts and returns the custody-safe
 * ArtifactReceipt. Never touches proxy recovery journals or verdict inputs.
 */
export function compressTrialArtifacts(opts: {
  trialDir: string;
  hostDir?: string;
  config?: ArtifactBoundsConfig;
  runtime?: ZstdRuntime;
}): TrialArtifactsResult {
  const bounds = resolveArtifactBounds(opts.config);
  const hostDir = opts.hostDir ?? (existsSync(join(opts.trialDir, "host")) ? join(opts.trialDir, "host") : opts.trialDir);
  const entries: CompressedArtifactEntry[] = [];
  let remainingCeiling = bounds.artifactMaxBytes;

  if (!bounds.compress) {
    return {
      receipt: {
        artifact_bytes_raw: 0,
        artifact_bytes_compressed: 0,
        artifact_sha256: computeArtifactsDigest([]),
        truncated_blobs: 0,
        spill_truncated: false,
        max_tool_output_bytes: bounds.maxToolOutputBytes,
        artifact_max_bytes: bounds.artifactMaxBytes,
        zstd_level: bounds.zstdLevel,
      },
      entries: [],
    };
  }

  assertNativeZstd(opts.runtime);

  const jsonlCandidates: { src: string; dest: string }[] = [
    { src: join(hostDir, "offering.jsonl"), dest: join(hostDir, "offering.jsonl.zst") },
    ...(hostDir !== opts.trialDir
      ? [{ src: join(opts.trialDir, "offering.jsonl"), dest: join(opts.trialDir, "offering.jsonl.zst") }]
      : []),
    { src: join(hostDir, "transcript.ndjson"), dest: join(hostDir, "transcript.jsonl.zst") },
    { src: join(hostDir, "tool-trace.jsonl"), dest: join(hostDir, "tool-trace.jsonl.zst") },
    { src: join(hostDir, "wire.jsonl"), dest: join(hostDir, "wire.jsonl.zst") },
  ];

  const stderrDest = join(hostDir, "cli-stderr.log.zst");
  const codexTarDest = join(hostDir, "codex-sessions.tar.zst");
  const managedDests = [...jsonlCandidates.map((c) => c.dest), stderrDest, codexTarDest];
  const staged: { tmpPath: string; destPath: string }[] = [];
  const committed: string[] = [];
  let extraSpillTruncated = false;

  try {
    for (const c of jsonlCandidates) {
      const st = lstatSync(c.src, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const relPath = relative(opts.trialDir, c.dest).split(sep).join("/");
      const { entry, tmpPath } = stageJsonlFile(c.src, c.dest, {
        ...bounds,
        relPath,
        remainingCeiling: Math.max(0, remainingCeiling),
        runtime: opts.runtime,
      });
      staged.push({ tmpPath, destPath: c.dest });
      remainingCeiling = Math.max(0, remainingCeiling - entry.raw_bytes);
      entries.push(entry);
    }

    const stderrSrc = join(hostDir, "cli-stderr.log");
    const stderrSt = lstatSync(stderrSrc, { throwIfNoEntry: false });
    if (stderrSt?.isFile() && !stderrSt.isSymbolicLink()) {
      const relPath = relative(opts.trialDir, stderrDest).split(sep).join("/");
      const { entry, tmpPath } = stagePlainLogFile(stderrSrc, stderrDest, relPath, bounds, Math.max(0, remainingCeiling), opts.runtime);
      staged.push({ tmpPath, destPath: stderrDest });
      remainingCeiling = Math.max(0, remainingCeiling - entry.raw_bytes);
      entries.push(entry);
    }

    const codexSessionsDir = join(hostDir, "codex-sessions");
    const rolloutFiles = collectRegularFiles(codexSessionsDir);
    if (rolloutFiles.length > 0) {
      const tarEofBytes = TAR_BLOCK * 2;
      if (remainingCeiling < tarEofBytes) {
        extraSpillTruncated = true;
      } else {
        let tarBudget = remainingCeiling - tarEofBytes;
        const tarEntries: { path: string; content: Uint8Array }[] = [];
        let tarTruncatedBlobs = 0;
        let tarSpillTruncated = false;
        for (const rel of rolloutFiles) {
          if (tarBudget < TAR_BLOCK) {
            tarSpillTruncated = true;
            break;
          }
          const maxContentBytes = Math.floor((tarBudget - TAR_BLOCK) / TAR_BLOCK) * TAR_BLOCK;
          const full = join(codexSessionsDir, ...rel.split("/"));
          const bounded = streamBoundJsonlFile(full, bounds, maxContentBytes);
          const content = Buffer.from(bounded.boundedText, "utf8");
          const memberTarBytes = TAR_BLOCK + Math.ceil(content.byteLength / TAR_BLOCK) * TAR_BLOCK;
          tarTruncatedBlobs += bounded.truncatedBlobs;
          if (bounded.spillTruncated) tarSpillTruncated = true;
          tarBudget = Math.max(0, tarBudget - memberTarBytes);
          tarEntries.push({ path: rel, content });
        }
        const packed = packTarZstd(tarEntries, { level: bounds.zstdLevel, runtime: opts.runtime });
        remainingCeiling = Math.max(0, remainingCeiling - packed.rawBytes);
        const tmpPath = writeStagedTemp(codexTarDest, packed.compressed);
        staged.push({ tmpPath, destPath: codexTarDest });
        entries.push({
          relPath: relative(opts.trialDir, codexTarDest).split(sep).join("/"),
          sourcePath: codexSessionsDir,
          destPath: codexTarDest,
          raw_bytes: packed.rawBytes,
          compressed_bytes: packed.compressed.byteLength,
          sha256: packed.sha256,
          truncated_blobs: tarTruncatedBlobs,
          spill_truncated: tarSpillTruncated,
        });
      }
    }

    const producedDests = new Set(staged.map((s) => s.destPath));
    for (const item of staged) {
      renameSync(item.tmpPath, item.destPath);
      committed.push(item.destPath);
    }
    for (const dest of managedDests) {
      if (!producedDests.has(dest)) {
        rmSync(dest, { force: true });
      }
    }
  } catch (error) {
    for (const item of staged) {
      try {
        rmSync(item.tmpPath, { force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
    if (committed.length > 0) {
      for (const dest of managedDests) {
        try {
          rmSync(dest, { force: true });
        } catch {
          // best-effort partial-commit cleanup
        }
      }
    }
    throw error;
  }

  const artifact_bytes_raw = entries.reduce((sum, e) => sum + e.raw_bytes, 0);
  const artifact_bytes_compressed = entries.reduce((sum, e) => sum + e.compressed_bytes, 0);
  const truncated_blobs = entries.reduce((sum, e) => sum + e.truncated_blobs, 0);
  const spill_truncated = extraSpillTruncated || entries.some((e) => e.spill_truncated);
  const artifact_sha256 = computeArtifactsDigest(entries);

  return {
    receipt: {
      artifact_bytes_raw,
      artifact_bytes_compressed,
      artifact_sha256,
      truncated_blobs,
      spill_truncated,
      max_tool_output_bytes: bounds.maxToolOutputBytes,
      artifact_max_bytes: bounds.artifactMaxBytes,
      zstd_level: bounds.zstdLevel,
    },
    entries,
  };
}

/** Pure allowlisted custody projection for artifact receipts: sizes and sha256 only. */
export function sanitizeArtifactReceiptForCustody(
  receipt: Pick<TrialArtifacts, "artifact_bytes_raw" | "artifact_bytes_compressed" | "artifact_sha256">,
): TrialArtifacts {
  return {
    artifact_bytes_compressed: Math.max(0, Math.floor(Number.isFinite(receipt.artifact_bytes_compressed) ? receipt.artifact_bytes_compressed : 0)),
    artifact_bytes_raw: Math.max(0, Math.floor(Number.isFinite(receipt.artifact_bytes_raw) ? receipt.artifact_bytes_raw : 0)),
    artifact_sha256: String(receipt.artifact_sha256),
  };
}

/** Alias projecting an ArtifactReceipt onto the closed TrialArtifacts schema shape. */
export const toTrialArtifacts = sanitizeArtifactReceiptForCustody;

/** Aggregates per-trial artifact receipts across a run: total sizes and a deterministic path-free sha256. */
export function aggregateTrialArtifacts(items: readonly TrialArtifacts[]): TrialArtifacts {
  const clean = items.map(sanitizeArtifactReceiptForCustody);
  const artifact_bytes_compressed = clean.reduce((sum, a) => sum + a.artifact_bytes_compressed, 0);
  const artifact_bytes_raw = clean.reduce((sum, a) => sum + a.artifact_bytes_raw, 0);
  let artifact_sha256: string;
  if (clean.length === 0) {
    artifact_sha256 = createHash("sha256").update("").digest("hex");
  } else if (clean.length === 1) {
    artifact_sha256 = clean[0]!.artifact_sha256;
  } else {
    const lines = clean
      .map((a) => a.artifact_bytes_compressed + ":" + a.artifact_sha256)
      .sort()
      .join("\n") + "\n";
    artifact_sha256 = createHash("sha256").update("gstack-evals.run.artifacts/1\n" + lines).digest("hex");
  }
  return { artifact_bytes_compressed, artifact_bytes_raw, artifact_sha256 };
}
