// The loop's local raw-output archive (workbench plan v2, step 1): content-addressed objects under
// <loop>/archive/objects/<first two hex>/<sha256>, and one manifest per try with paths, sha256 and byte counts. Step 4
// replaces it with the encrypted S3 archive; the manifest's digest is what the attempt log records either way.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { insideRepo } from "../../lanes/review-noloss/suite.ts";
import { REPO_ROOT } from "../cli.ts";
import type { ReasonCode } from "../errors/codes.ts";
import { canonical } from "../trial/cache.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

const sha = (data: string | Buffer | Uint8Array) => createHash("sha256").update(data).digest("hex");
const objectPath = (archive: string, digest: string) => join(archive, "objects", digest.slice(0, 2), digest);
const toBuffer = (raw: Buffer | Uint8Array): Buffer => (Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));

/** Minimal content-addressed object reader compatible with local disk or remote object stores. */
export interface ArchiveSource {
  get(digest: string): Buffer | Uint8Array | null;
}

/** Reads verified-shape content-addressed objects from a local <loop>/archive directory. */
export function localArchiveSource(archive: string): ArchiveSource {
  return {
    get(digest: string): Buffer | null {
      if (!HEX64.test(digest)) return null;
      const p = objectPath(archive, digest);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        return null;
      }
      if (st.isSymbolicLink() || !st.isFile()) return null;
      return readFileSync(p);
    },
  };
}

export class ArchiveRestoreError extends Error {
  constructor(
    readonly code: ReasonCode,
    readonly reason: string,
  ) {
    super(code + " " + reason);
    this.name = "ArchiveRestoreError";
  }
}

/** Stores bytes under a key (their sha256 by default); storing the same bytes again is a no-op, other bytes under a held key refuse. */
export function archivePut(archive: string, data: string | Buffer | Uint8Array, key: string = sha(data)): string {
  const path = objectPath(archive, key);
  if (existsSync(path)) {
    if (sha(readFileSync(path)) !== sha(data)) throw new Error("E_ARCHIVE_PUT archive object " + key + " already holds other bytes");
    return key;
  }
  mkdirSync(join(archive, "objects", key.slice(0, 2)), { recursive: true });
  writeFileSync(path + ".tmp", data);
  renameSync(path + ".tmp", path);
  return key;
}

export const archiveHas = (archive: string, key: string, data: string | Buffer | Uint8Array): boolean => existsSync(objectPath(archive, key)) && sha(readFileSync(objectPath(archive, key))) === sha(data);

export interface Manifest {
  schema: 1;
  run: string;
  files: { path: string; sha256: string; bytes: number }[];
}

/** Archives every file and writes the run's manifest; returns its digest and the files that were missing, which the caller refuses. */
export function archiveRun(archive: string, run: string, files: string[]): { digest: string; manifest: Manifest; missing: string[] } {
  const missing = files.filter((f) => !existsSync(f) || !statSync(f).isFile());
  const kept = [...new Set(files.filter((f) => !missing.includes(f)))].sort();
  const manifest: Manifest = { schema: 1, run, files: kept.map((f) => { const data = readFileSync(f); return { path: f, sha256: archivePut(archive, data), bytes: data.length }; }) };
  const text = canonical(manifest);
  const digest = archivePut(archive, text);
  return { digest, manifest, missing };
}

/** Re-hashes every object a manifest names. */
export function archiveVerify(archive: string, digest: string): string[] {
  const path = objectPath(archive, digest);
  if (!existsSync(path) || sha(readFileSync(path)) !== digest) return ["manifest " + digest + " is missing or altered"];
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  return manifest.files.filter((f) => !existsSync(objectPath(archive, f.sha256)) || sha(readFileSync(objectPath(archive, f.sha256))) !== f.sha256).map((f) => f.path + " (" + f.sha256 + ") is missing or altered");
}

/** Why restoring a sealed suite's archive into destDir would write held-out material inside the repo, or null (mirrors sealedSinkProblem). */
export function sealedRestoreOutProblem(
  destDir: string,
  opts: { sealed: boolean; sealedCatalogs?: boolean; unverifiedReason?: string; suiteId?: string; repoRoot?: string },
): string | null {
  if (!(opts.sealed || opts.sealedCatalogs || opts.unverifiedReason)) return null;
  if (!insideRepo(destDir, opts.repoRoot ?? REPO_ROOT)) return null;
  const label = opts.suiteId ? "suite " + opts.suiteId : "this loop";
  const reason = opts.unverifiedReason
    ? " could not be verified as unsealed (" + opts.unverifiedReason + ")"
    : opts.sealed
      ? " is sealed"
      : " reads catalogs under the sealed root";
  return (
    label +
    reason +
    ", and restore --out " +
    resolve(destDir) +
    " is inside the repo; restore sealed outputs outside it"
  );
}

export interface ArchiveRestoreOptions {
  sealed?: boolean;
  sealedCatalogs?: boolean;
  unverifiedReason?: string;
  suiteId?: string;
  repoRoot?: string;
}

export interface RestoredFileEntry {
  originalPath: string;
  relativePath: string;
  restoredPath: string;
  sha256: string;
  bytes: number;
}

export interface ArchiveRestoreResult {
  digest: string;
  manifest: Manifest;
  root: string;
  entries: RestoredFileEntry[];
  byOriginalPath: Map<string, string>;
}

/** Verifies targetPath is a regular non-symlink file whose realpath stays strictly inside rootDir. */
export function assertPathInsideDir(targetPath: string, rootDir: string, what = "file"): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (e) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", what + " " + targetPath + " cannot be inspected: " + (e as Error).message);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", what + " " + targetPath + " is a symlink or not a regular file");
  }
  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(targetPath);
  const rel = relative(realRoot, realTarget);
  if (!rel || isAbsolute(rel) || rel.split(sep)[0] === "..") {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", what + " " + targetPath + " resolves outside " + rootDir);
  }
}

/** Verifies destDir does not exist or is a real, non-symlink empty directory; refuses otherwise. */
export function assertEmptyRestoreDest(destDir: string): { existed: boolean } {
  let st;
  try {
    st = lstatSync(destDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { existed: false };
    throw e;
  }
  if (st.isSymbolicLink()) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "restore destination " + destDir + " is a symlink");
  }
  if (!st.isDirectory()) {
    throw new ArchiveRestoreError("E_RESTORE_NOT_EMPTY", "restore destination " + destDir + " already exists and is not a directory");
  }
  if (readdirSync(destDir).length > 0) {
    throw new ArchiveRestoreError("E_RESTORE_NOT_EMPTY", "restore destination " + destDir + " is not empty; pass an empty or new directory");
  }
  return { existed: true };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readVerifiedManifest(src: ArchiveSource, digest: string): { manifest: Manifest; objects: Map<string, Buffer> } {
  if (!HEX64.test(digest)) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest digest " + JSON.stringify(digest) + " is not a 64-character lowercase sha256");
  }
  const rawManifest = src.get(digest);
  if (rawManifest === null) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " is missing from archive");
  }
  const manifestBuf = toBuffer(rawManifest);
  if (sha(manifestBuf) !== digest) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " does not match its sha256 digest");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_FATAL.decode(manifestBuf));
  } catch (e) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " is not valid UTF-8 JSON: " + (e as Error).message);
  }
  if (!isPlainObject(parsed) || parsed.schema !== 1 || typeof parsed.run !== "string" || !Array.isArray(parsed.files)) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " does not match archive manifest schema 1");
  }
  const seenPaths = new Set<string>();
  const validatedFiles: Manifest["files"] = [];
  for (const [i, item] of parsed.files.entries()) {
    if (
      !isPlainObject(item) ||
      typeof item.path !== "string" ||
      item.path.length === 0 ||
      typeof item.sha256 !== "string" ||
      !HEX64.test(item.sha256) ||
      typeof item.bytes !== "number" ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 0
    ) {
      throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " files[" + i + "] is malformed");
    }
    if (seenPaths.has(item.path)) {
      throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest " + digest + " lists duplicate path " + JSON.stringify(item.path));
    }
    seenPaths.add(item.path);
    validatedFiles.push({ path: item.path, sha256: item.sha256, bytes: item.bytes });
  }
  const objects = new Map<string, Buffer>();
  for (const f of validatedFiles) {
    let buf = objects.get(f.sha256);
    if (!buf) {
      const raw = src.get(f.sha256);
      if (raw === null) {
        throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "archive object " + f.sha256 + " for " + f.path + " is missing");
      }
      buf = toBuffer(raw);
      if (sha(buf) !== f.sha256) {
        throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "archive object " + f.sha256 + " for " + f.path + " does not match its sha256 digest");
      }
      objects.set(f.sha256, buf);
    }
    if (buf.length !== f.bytes) {
      throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "archive object " + f.sha256 + " for " + f.path + " has " + buf.length + " bytes, expected " + f.bytes);
    }
  }
  return { manifest: { schema: 1, run: parsed.run, files: validatedFiles }, objects };
}

function sanitizeSegment(raw: string, isLeaf: boolean): string {
  let clean = raw.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!clean || clean === "." || clean === ".." || clean.startsWith(".")) {
    clean = "_" + clean.replace(/^\.+/, "");
  }
  if (clean.length > 120) {
    const suffix = "-" + sha(raw).slice(0, 8);
    if (isLeaf) {
      const dot = clean.lastIndexOf(".");
      const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : "";
      clean = clean.slice(0, Math.max(1, 120 - suffix.length - ext.length)) + suffix + ext;
    } else {
      clean = clean.slice(0, 120 - suffix.length) + suffix;
    }
  }
  return clean;
}

function sanitizeManifestRelativeParts(rawPath: string, usedLower: Set<string>): string[] {
  if (rawPath.includes("\0")) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest path contains a NUL byte");
  }
  const normalized = rawPath.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
  const rawParts = normalized.split("/");
  if (rawParts.some((p) => p === "..")) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest path " + JSON.stringify(rawPath) + " contains a parent traversal segment");
  }
  const filtered = rawParts.filter((p) => p.length > 0 && p !== ".");
  if (filtered.length === 0) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest path " + JSON.stringify(rawPath) + " has no filename component");
  }
  let parts = filtered.map((seg, idx) => sanitizeSegment(seg, idx === filtered.length - 1));
  let key = parts.join("/").toLowerCase();
  if (usedLower.has(key)) {
    parts = ["_dup_" + sha(rawPath).slice(0, 12), ...parts];
    key = parts.join("/").toLowerCase();
  }
  if (usedLower.has(key)) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "manifest path " + JSON.stringify(rawPath) + " collided after sanitization");
  }
  usedLower.add(key);
  return parts;
}

function ensureSafeDir(rootDir: string, parts: readonly string[]): string {
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "restore directory " + rootDir + " is a symlink or not a directory");
  }
  let cur = rootDir;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0")) {
      throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "unsafe restore path segment " + JSON.stringify(part));
    }
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "restore parent " + cur + " is a symlink or not a directory");
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      mkdirSync(cur, { mode: 0o700 });
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "restore parent " + cur + " is not a real directory after creation");
      }
    }
  }
  return cur;
}

function writeExclusiveFile(targetPath: string, data: Buffer): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(targetPath, flags, 0o600);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/**
 * Restores one or more manifests into sanitized relative paths under destDir/restored.
 * Verifies every manifest digest before JSON parsing and re-hashes every object before writing.
 */
export function archiveRestoreMany(
  source: string | ArchiveSource,
  manifests: readonly { label: string | null; digest: string }[],
  destDir: string,
  opts: ArchiveRestoreOptions = {},
): { root: string; results: Map<string, ArchiveRestoreResult> } {
  const sealedProblem = sealedRestoreOutProblem(destDir, {
    sealed: opts.sealed === true,
    sealedCatalogs: opts.sealedCatalogs === true,
    unverifiedReason: opts.unverifiedReason,
    suiteId: opts.suiteId,
    repoRoot: opts.repoRoot,
  });
  if (sealedProblem) throw new ArchiveRestoreError("E_USAGE", sealedProblem);

  const absDest = resolve(destDir);
  const { existed } = assertEmptyRestoreDest(absDest);
  const src: ArchiveSource = typeof source === "string" ? localArchiveSource(source) : source;

  const seenLabels = new Set<string>();
  const verified = manifests.map((item, idx) => {
    const labelKey = item.label === null ? "__single_" + idx : item.label;
    if (item.label !== null && (!/^[A-Za-z0-9._-]+$/.test(item.label) || item.label === "." || item.label === ".." || item.label.startsWith("."))) {
      throw new ArchiveRestoreError("E_USAGE", "invalid restore manifest label " + JSON.stringify(item.label));
    }
    if (seenLabels.has(labelKey)) {
      throw new ArchiveRestoreError("E_USAGE", "duplicate restore manifest label " + JSON.stringify(labelKey));
    }
    seenLabels.add(labelKey);
    return { item, labelKey, ...readVerifiedManifest(src, item.digest) };
  });

  let createdDest = false;
  const restoredRoot = join(absDest, "restored");
  let createdRestored = false;
  try {
    if (!existed) {
      const parentDir = dirname(absDest);
      if (parentDir && parentDir !== absDest && !existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true });
      }
      try {
        mkdirSync(absDest, { mode: 0o700 });
        createdDest = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          throw new ArchiveRestoreError("E_RESTORE_NOT_EMPTY", "restore destination " + absDest + " was created concurrently; pass an empty or new directory");
        }
        throw e;
      }
      const postStat = lstatSync(absDest);
      if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
        throw new ArchiveRestoreError("E_ARCHIVE_TAMPER", "restore destination " + absDest + " is not a real directory");
      }
      if (readdirSync(absDest).length > 0) {
        throw new ArchiveRestoreError("E_RESTORE_NOT_EMPTY", "restore destination " + absDest + " is not empty");
      }
    }
    try {
      mkdirSync(restoredRoot, { mode: 0o700 });
      createdRestored = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ArchiveRestoreError("E_RESTORE_NOT_EMPTY", "restore destination " + absDest + " is already in use (" + restoredRoot + " already exists)");
      }
      throw e;
    }
    const results = new Map<string, ArchiveRestoreResult>();

    for (const v of verified) {
      const usedLower = new Set<string>();
      const entries: RestoredFileEntry[] = [];
      const byOriginalPath = new Map<string, string>();
      const prefix = v.item.label !== null ? [v.item.label] : [];
      for (const f of v.manifest.files) {
        const relParts = [...prefix, ...sanitizeManifestRelativeParts(f.path, usedLower)];
        const parentDir = ensureSafeDir(restoredRoot, relParts.slice(0, -1));
        const targetPath = join(parentDir, relParts.at(-1)!);
        const data = v.objects.get(f.sha256)!;
        writeExclusiveFile(targetPath, data);
        assertPathInsideDir(targetPath, restoredRoot, "restored file");
        const relativePath = relParts.join("/");
        entries.push({
          originalPath: f.path,
          relativePath,
          restoredPath: targetPath,
          sha256: f.sha256,
          bytes: f.bytes,
        });
        byOriginalPath.set(f.path, targetPath);
      }
      results.set(v.labelKey, {
        digest: v.item.digest,
        manifest: v.manifest,
        root: restoredRoot,
        entries,
        byOriginalPath,
      });
    }
    return { root: restoredRoot, results };
  } catch (e) {
    if (createdDest) {
      try {
        rmSync(absDest, { recursive: true, force: true });
      } catch (cleanupErr) {
        void cleanupErr;
      }
    } else if (createdRestored) {
      try {
        rmSync(restoredRoot, { recursive: true, force: true });
      } catch (cleanupErr) {
        void cleanupErr;
      }
    }
    throw e;
  }
}

/**
 * Restores a single archived run manifest into sanitized relative paths under destDir/restored.
 * Verifies the manifest digest before JSON parsing, re-hashes every object, refuses non-empty
 * destDir and in-repo sealed destinations, checks every parent with lstat, and writes with O_EXCL.
 */
export function archiveRestore(
  source: string | ArchiveSource,
  digest: string,
  destDir: string,
  opts: ArchiveRestoreOptions = {},
): ArchiveRestoreResult {
  const { results } = archiveRestoreMany(source, [{ label: null, digest }], destDir, opts);
  return results.get("__single_0")!;
}
