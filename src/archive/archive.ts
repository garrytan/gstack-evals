// The encrypted raw-output archive (plan a-e15ecb9ef31f, section 4). Every object is age-encrypted to public
// recipients before upload, named by the sha256 of its plaintext, and checked again by digest on the way out.
// Run hosts hold only public recipients and put-capable S3 credentials; the private identity is read only by get and
// verify, from EVAL_ARCHIVE_AGE_IDENTITY, and is never written anywhere.
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { CODES } from "../errors/codes.ts";
import { ArtifactError, computeArtifactsDigest, DEFAULT_MAX_DECOMPRESS_BYTES, KNOWN_TRIAL_ZSTD_ARTIFACTS, zstdDecompress } from "../trial/artifacts.ts";
import type { TrialArtifacts } from "../types.ts";
import { Decrypter, Encrypter } from "./vendor/typage/index.ts";

export const ARCHIVE_ENV = ["EVAL_ARCHIVE_S3_ENDPOINT", "EVAL_ARCHIVE_S3_BUCKET", "EVAL_ARCHIVE_S3_REGION", "EVAL_ARCHIVE_S3_ACCESS_KEY_ID", "EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY"] as const;
export const IDENTITY_ENV = "EVAL_ARCHIVE_AGE_IDENTITY";
export const RECIPIENTS_FILE = join(import.meta.dir, "..", "..", "archive", "recipients.txt");
export const SHM_ROOT = "/dev/shm";
export const SEALED_MARKER = ".gstack-evals-sealed";
/** Prefix of the name leftovers --remove moves a dead sealed directory to before deleting it, so a cut-short removal is still found. */
export const LEFTOVER_TOMBSTONE = ".gstack-evals-leftover-";
const MARKER_FORMAT = /^[0-9a-f]{64}\npid=[1-9]\d*\nstart=\d*\n$/;
export const MANIFEST_SCHEMA = "gstack-evals.archive.manifest/1";
export const POINTER_SCHEMA = "gstack-evals.archive.pointer/1";
const PART_SIZE = 8 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export type ArchiveCode = "E_USAGE" | "E_KEY_MISSING" | "E_ARCHIVE_RECIPIENTS" | "E_ARCHIVE_IDENTITY" | "E_ARCHIVE_UPLOAD" | "E_ARCHIVE_FETCH" | "E_ARCHIVE_TAMPER" | "E_ARCHIVE_CUSTODY";

export const ARCHIVE_FIX: Record<ArchiveCode, string> = {
  E_USAGE: "bun src/archive/cli.ts --help lists the commands and flags.",
  E_KEY_MISSING: "Set the named variable in the shell that runs the archive. Values are read by name and never printed.",
  E_ARCHIVE_RECIPIENTS: CODES.E_ARCHIVE_RECIPIENTS.fix,
  E_ARCHIVE_IDENTITY: CODES.E_ARCHIVE_IDENTITY.fix,
  E_ARCHIVE_UPLOAD: CODES.E_ARCHIVE_UPLOAD.fix,
  E_ARCHIVE_FETCH: CODES.E_ARCHIVE_FETCH.fix,
  E_ARCHIVE_TAMPER: CODES.E_ARCHIVE_TAMPER.fix,
  E_ARCHIVE_CUSTODY: CODES.E_ARCHIVE_CUSTODY.fix,
};

export class ArchiveError extends Error {
  constructor(readonly code: ArchiveCode, message: string) {
    super(message);
  }
}

export interface Recipients {
  sealed: string[];
  open: string[];
}

export interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
  object: string;
}

/** Custody-safe aggregate artifact sizes and content digest (never names files or sealed content). */
export type ArchiveArtifactSummary = TrialArtifacts;

export interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  run_id: string;
  loop: string;
  sealed: boolean;
  created_at: string;
  files: ManifestFile[];
  artifacts?: ArchiveArtifactSummary;
}

/** The local copy of a manifest that sits beside the attempt log. Sealed pointers carry digests only, no paths. */
export interface Pointer {
  schema: typeof POINTER_SCHEMA;
  run_id: string;
  loop: string;
  sealed: boolean;
  manifest_sha256: string;
  manifest_object: string;
  files: { path?: string; sha256: string; bytes?: number }[];
  artifacts?: ArchiveArtifactSummary;
}

export interface Store {
  client: Bun.S3Client;
  /** Replaces every archive credential value with its variable name. */
  redact: (text: string) => string;
}

type Env = Record<string, string | undefined>;

export function openStore(env: Env = process.env): Store {
  const missing = ARCHIVE_ENV.filter((name) => !env[name]);
  if (missing.length) throw new ArchiveError("E_KEY_MISSING", "archive: not set: " + missing.join(", "));
  const values = ARCHIVE_ENV.map((name) => [name, env[name]!] as const).filter(([, v]) => v.length >= 6);
  const redact = (text: string) => values.reduce((t, [name, v]) => t.split(v).join("<" + name + ">"), text);
  const client = new Bun.S3Client({
    endpoint: env.EVAL_ARCHIVE_S3_ENDPOINT,
    bucket: env.EVAL_ARCHIVE_S3_BUCKET,
    region: env.EVAL_ARCHIVE_S3_REGION,
    accessKeyId: env.EVAL_ARCHIVE_S3_ACCESS_KEY_ID,
    secretAccessKey: env.EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY,
  });
  return { client, redact };
}

export function parseRecipients(text: string): Recipients {
  const out: Recipients = { sealed: [], open: [] };
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (/AGE-SECRET-KEY-/i.test(line)) throw new ArchiveError("E_ARCHIVE_RECIPIENTS", "recipients line " + (i + 1) + " holds a private age identity; only public recipients belong there");
    if (!line || line.startsWith("#")) continue;
    const [set, recipient, ...rest] = line.split(/\s+/);
    if ((set !== "sealed" && set !== "open") || !recipient || rest.length) throw new ArchiveError("E_ARCHIVE_RECIPIENTS", "recipients line " + (i + 1) + " is not \"sealed <age1...>\" or \"open <age1...>\"");
    try {
      new Encrypter().addRecipient(recipient);
    } catch {
      throw new ArchiveError("E_ARCHIVE_RECIPIENTS", "recipients line " + (i + 1) + " is not a valid age recipient");
    }
    out[set].push(recipient);
  }
  const both = out.sealed.filter((r) => out.open.includes(r));
  if (both.length) throw new ArchiveError("E_ARCHIVE_RECIPIENTS", both.length + " recipient(s) are in both the sealed and the open set; the sets must be separate");
  return out;
}

export function loadRecipients(path = RECIPIENTS_FILE): Recipients {
  return parseRecipients(readFileSync(path, "utf8"));
}

/** Content-addressed key. Sealed objects live under their own prefix, so an open run never overwrites a sealed object. */
export function objectKey(sha256: string, sealed: boolean): string {
  return (sealed ? "sealed/objects/" : "objects/") + sha256.slice(0, 2) + "/" + sha256 + ".age";
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && code !== e.message ? code + ": " + e.message : e.message;
}

/** An fs error as its code alone for a sealed run, since node puts the path in the message. */
function fsReason(e: unknown, sealed: boolean): string {
  const code = (e as { code?: unknown })?.code;
  return sealed ? (typeof code === "string" ? code : "error") : describe(e);
}

function hashing(hasher: Bun.CryptoHasher, count: { bytes: number }): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream({
    transform(chunk, controller) {
      hasher.update(chunk);
      count.bytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
}

/** Reads an open file from its start, so the hash pass and the upload pass read the same inode. */
function fdStream(fd: number): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const buf = new Uint8Array(1024 * 1024);
      const n = readSync(fd, buf, 0, buf.length, position);
      position += n;
      if (n === 0) controller.close();
      else controller.enqueue(buf.subarray(0, n));
    },
  });
}

interface Listed {
  full: string;
  dev: number;
  ino: number;
}

/**
 * Opens a listed file without following a symlink, and refuses it unless it is still the inode the listing saw. A
 * sealed run's error names the file by its 1-based place in the manifest, never by path.
 */
function openListed(root: string, f: Listed, index: number, sealed: boolean): number {
  const name = sealed ? "file " + (index + 1) : relative(root, f.full);
  let fd: number;
  try {
    fd = openSync(f.full, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    throw new ArchiveError("E_USAGE", "archive put: cannot open " + name + ": " + fsReason(e, sealed));
  }
  const st = fstatSync(fd);
  if (!st.isFile() || st.dev !== f.dev || st.ino !== f.ino) {
    closeSync(fd);
    throw new ArchiveError("E_USAGE", "archive put: " + name + " was replaced while it was being archived");
  }
  return fd;
}

async function hashStream(stream: ReadableStream<Uint8Array>): Promise<{ sha256: string; bytes: number }> {
  const hasher = new Bun.CryptoHasher("sha256");
  const count = { bytes: 0 };
  for await (const chunk of stream) {
    hasher.update(chunk);
    count.bytes += chunk.length;
  }
  return { sha256: hasher.digest("hex"), bytes: count.bytes };
}

/** Lists every regular file under root. A sealed run's errors leave out every file and directory name. */
function listFiles(root: string, sealed: boolean): Listed[] {
  const out: Listed[] = [];
  const where = (p: string, sep: string) => (sealed ? "" : sep + (relative(root, p) || "."));
  const walk = (dir: string) => {
    let names: Buffer[];
    try {
      names = readdirSync(dir, { encoding: "buffer" }).sort(Buffer.compare);
    } catch (e) {
      throw new ArchiveError("E_USAGE", "archive put: cannot list a directory" + where(dir, " ") + ": " + fsReason(e, sealed));
    }
    for (const raw of names) {
      const name = raw.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(raw)) throw new ArchiveError("E_USAGE", "archive put: refusing a file name that is not valid UTF-8" + where(dir, " in "));
      const full = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch (e) {
        throw new ArchiveError("E_USAGE", "archive put: cannot read a listed entry" + where(full, " ") + ": " + fsReason(e, sealed));
      }
      if (st.isSymbolicLink()) throw new ArchiveError("E_USAGE", "archive put: refusing a symlink" + where(full, ": "));
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push({ full, dev: st.dev, ino: st.ino });
    }
  };
  walk(root);
  return out;
}

async function upload(store: Store, key: string, plaintext: ReadableStream<Uint8Array>, recipients: string[], expect?: string): Promise<void> {
  const enc = new Encrypter();
  for (const r of recipients) enc.addRecipient(r);
  const hasher = new Bun.CryptoHasher("sha256");
  const count = { bytes: 0 };
  const writer = store.client.file(key).writer({ partSize: PART_SIZE, retry: 2 });
  try {
    let pending = 0;
    for await (const chunk of await enc.encrypt(plaintext.pipeThrough(hashing(hasher, count)))) {
      await writer.write(chunk);
      pending += chunk.length;
      if (pending >= PART_SIZE) {
        await writer.flush();
        pending = 0;
      }
    }
    // A writer ended early completes a truncated object, so end() runs only after the whole plaintext was read and matched.
    if (expect && hasher.digest("hex") !== expect) throw new Error("the file changed while it was being archived");
    await writer.end();
  } catch (e) {
    throw new ArchiveError("E_ARCHIVE_UPLOAD", store.redact("archive put: upload of " + key + " failed: " + describe(e)));
  }
}

export interface PutOptions {
  dir: string;
  runId: string;
  loop: string;
  sealed: boolean;
  store: Store;
  recipients: Recipients;
  env?: Env;
  now?: () => Date;
  /** Optional explicit custody-safe artifact receipt to record in the encrypted manifest (and open pointers). */
  artifacts?: ArchiveArtifactSummary;
  /** Optional per-file uncompressed ceiling when validating known trial .zst artifacts (defaults to 64 MiB). */
  maxArtifactDecompressBytes?: number;
}

/** Archives every regular file under dir. Any failed upload throws and no manifest is written. */
export async function archivePut(opts: PutOptions): Promise<Pointer> {
  const env = opts.env ?? process.env;
  if (env[IDENTITY_ENV]) throw new ArchiveError("E_ARCHIVE_IDENTITY", "archive put: " + IDENTITY_ENV + " is set; run hosts must never hold the private identity, and put needs only public recipients");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(opts.runId)) throw new ArchiveError("E_USAGE", "archive put: --run must be 1 to 128 of A-Z a-z 0-9 . _ : -");
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(opts.loop)) throw new ArchiveError("E_USAGE", "archive put: --loop must be 1 to 128 of A-Z a-z 0-9 . _ : / -");
  const recipients = opts.sealed ? opts.recipients.sealed : opts.recipients.open;
  if (!recipients.length) throw new ArchiveError("E_ARCHIVE_RECIPIENTS", "archive put: no " + (opts.sealed ? "sealed" : "open") + " recipients in the recipients file");
  const root = resolve(opts.dir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new ArchiveError("E_USAGE", "archive put: not a directory" + (opts.sealed ? "" : ": " + opts.dir));
  if (opts.artifacts !== undefined && !validArtifactSummary(opts.artifacts)) {
    throw new ArchiveError("E_USAGE", "archive put: artifacts summary must carry non-negative integer byte counts and a 64-hex sha256");
  }
  const files: ManifestFile[] = [];
  const sent = new Set<string>();
  const all = listFiles(root, opts.sealed).map((f) => ({ ...f, path: relative(root, f.full).split(sep).join("/") }));
  const unsafe = all.find((f) => !safePath(f.path));
  if (unsafe) throw new ArchiveError("E_USAGE", "archive put: get could never restore a path in this run, so nothing was uploaded" + (opts.sealed ? "" : ": " + JSON.stringify(unsafe.path)));
  if (
    opts.maxArtifactDecompressBytes !== undefined &&
    (!Number.isSafeInteger(opts.maxArtifactDecompressBytes) || opts.maxArtifactDecompressBytes <= 0)
  ) {
    throw new ArchiveError("E_USAGE", "archive put: maxArtifactDecompressBytes must be a positive integer");
  }
  const decodeLimit = opts.maxArtifactDecompressBytes ?? DEFAULT_MAX_DECOMPRESS_BYTES;
  const zstdMeta = new Map<number, { relPath: string; sha256: string; bytes: number; rawBytes: number }>();
  for (const [i, f] of all.entries()) {
    if (!KNOWN_TRIAL_ZSTD_ARTIFACTS.has(basename(f.path))) continue;
    const fd = openListed(root, f, i, opts.sealed);
    try {
      const chunks: Uint8Array[] = [];
      const hasher = new Bun.CryptoHasher("sha256");
      let bytes = 0;
      for await (const chunk of fdStream(fd)) {
        hasher.update(chunk);
        bytes += chunk.length;
        if (bytes > decodeLimit * 2) {
          throw new ArchiveError("E_USAGE", "archive put: zstd artifact exceeds size limit" + (opts.sealed ? " at file " + (i + 1) : ": " + f.path));
        }
        chunks.push(chunk);
      }
      const sha256 = hasher.digest("hex");
      const buf = Buffer.concat(chunks);
      let decoded: Uint8Array;
      try {
        decoded = zstdDecompress(new Uint8Array(buf), { maxOutputLength: decodeLimit });
      } catch (e) {
        const reason = e instanceof ArtifactError ? e.code : "ZSTD_CORRUPT";
        throw new ArchiveError("E_USAGE", "archive put: invalid zstd artifact" + (opts.sealed ? " at file " + (i + 1) : " " + f.path) + " (" + reason + ")");
      }
      zstdMeta.set(i, { relPath: f.path, sha256, bytes, rawBytes: decoded.byteLength });
    } finally {
      closeSync(fd);
    }
  }
  const hasTrialZstd = zstdMeta.size > 0;
  let artifactRawBytes = 0;
  let artifactCompressedBytes = 0;
  const trialArtifactDigestInputs: { relPath: string; compressed_bytes: number; sha256: string }[] = [];
  for (const pre of zstdMeta.values()) {
    artifactRawBytes += pre.rawBytes;
    artifactCompressedBytes += pre.bytes;
    trialArtifactDigestInputs.push({ relPath: pre.relPath, compressed_bytes: pre.bytes, sha256: pre.sha256 });
  }
  const derivedArtifacts: ArchiveArtifactSummary | undefined = hasTrialZstd
    ? {
        artifact_bytes_raw: artifactRawBytes,
        artifact_bytes_compressed: artifactCompressedBytes,
        artifact_sha256: computeArtifactsDigest(trialArtifactDigestInputs),
      }
    : undefined;
  if (opts.artifacts !== undefined) {
    const expected = derivedArtifacts ?? {
      artifact_bytes_raw: 0,
      artifact_bytes_compressed: 0,
      artifact_sha256: computeArtifactsDigest([]),
    };
    if (
      opts.artifacts.artifact_bytes_raw !== expected.artifact_bytes_raw ||
      opts.artifacts.artifact_bytes_compressed !== expected.artifact_bytes_compressed ||
      opts.artifacts.artifact_sha256 !== expected.artifact_sha256
    ) {
      throw new ArchiveError("E_USAGE", "archive put: caller-supplied artifacts summary does not match the archived trial .zst files");
    }
  }
  for (const [i, f] of all.entries()) {
    const fd = openListed(root, f, i, opts.sealed);
    try {
      const pre = zstdMeta.get(i);
      const { sha256, bytes } = pre ? { sha256: pre.sha256, bytes: pre.bytes } : await hashStream(fdStream(fd));
      const object = objectKey(sha256, opts.sealed);
      files.push({ path: f.path, sha256, bytes, object });
      if (sent.has(object)) continue;
      await upload(opts.store, object, fdStream(fd), recipients, sha256);
      sent.add(object);
    } finally {
      closeSync(fd);
    }
  }
  const artifacts: ArchiveArtifactSummary | undefined = derivedArtifacts
    ? derivedArtifacts
    : opts.artifacts
      ? {
          artifact_bytes_raw: opts.artifacts.artifact_bytes_raw,
          artifact_bytes_compressed: opts.artifacts.artifact_bytes_compressed,
          artifact_sha256: opts.artifacts.artifact_sha256,
        }
      : undefined;
  const manifest: Manifest = { schema: MANIFEST_SCHEMA, run_id: opts.runId, loop: opts.loop, sealed: opts.sealed, created_at: (opts.now?.() ?? new Date()).toISOString(), files, ...(artifacts ? { artifacts } : {}) };
  const body = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
  if (body.length > MAX_MANIFEST_BYTES) throw new ArchiveError("E_USAGE", "archive put: the run manifest would be " + body.length + " bytes, over the " + MAX_MANIFEST_BYTES + " get reads, so no manifest was written; split the run into smaller directories");
  const manifestSha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const manifestObject = objectKey(manifestSha, opts.sealed);
  await upload(opts.store, manifestObject, new Blob([body]).stream(), recipients, manifestSha);
  return {
    schema: POINTER_SCHEMA,
    run_id: opts.runId,
    loop: opts.loop,
    sealed: opts.sealed,
    manifest_sha256: manifestSha,
    manifest_object: manifestObject,
    files: files.map((f) => (opts.sealed ? { sha256: f.sha256 } : { path: f.path, sha256: f.sha256, bytes: f.bytes })),
    ...(!opts.sealed && artifacts ? { artifacts } : {}),
  };
}

function validArtifactSummary(a: unknown): a is ArchiveArtifactSummary {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  const o = a as Record<string, unknown>;
  return (
    typeof o.artifact_bytes_raw === "number" &&
    Number.isSafeInteger(o.artifact_bytes_raw) &&
    o.artifact_bytes_raw >= 0 &&
    typeof o.artifact_bytes_compressed === "number" &&
    Number.isSafeInteger(o.artifact_bytes_compressed) &&
    o.artifact_bytes_compressed >= 0 &&
    typeof o.artifact_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(o.artifact_sha256)
  );
}

export function parsePointer(text: string): Pointer {
  let p: Pointer;
  try {
    p = JSON.parse(text);
  } catch {
    throw new ArchiveError("E_USAGE", "archive: the manifest pointer is not JSON");
  }
  if (p?.schema !== POINTER_SCHEMA || typeof p.manifest_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.manifest_sha256) || !Array.isArray(p.files) || typeof p.sealed !== "boolean") {
    throw new ArchiveError("E_USAGE", "archive: the manifest pointer is not a " + POINTER_SCHEMA + " file");
  }
  if (typeof p.run_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(p.run_id) || typeof p.loop !== "string" || !/^[A-Za-z0-9._:/-]{1,128}$/.test(p.loop)) {
    throw new ArchiveError("E_USAGE", "archive: the manifest pointer's run id or loop has characters put never writes");
  }
  if (p.artifacts !== undefined) {
    if (!validArtifactSummary(p.artifacts)) {
      throw new ArchiveError("E_USAGE", "archive: the manifest pointer's artifacts summary is invalid");
    }
    if (p.sealed) {
      delete p.artifacts;
    }
  }
  if (p.manifest_object !== objectKey(p.manifest_sha256, p.sealed)) throw new ArchiveError("E_ARCHIVE_TAMPER", "archive: the pointer's manifest object is not the key its digest and sealed flag give");
  return p;
}

export function readIdentities(env: Env = process.env): string[] {
  const ids = (env[IDENTITY_ENV] ?? "").split(/\s+/).filter((l) => l.startsWith("AGE-SECRET-KEY-"));
  if (!ids.length) throw new ArchiveError("E_ARCHIVE_IDENTITY", "archive: " + IDENTITY_ENV + " is not set or holds no AGE-SECRET-KEY- identity");
  for (const [i, id] of ids.entries()) {
    try {
      new Decrypter().addIdentity(id);
    } catch {
      throw new ArchiveError("E_ARCHIVE_IDENTITY", "archive: identity " + (i + 1) + " in " + IDENTITY_ENV + " does not parse");
    }
  }
  return ids;
}

function decrypter(identities: string[]): Decrypter {
  const d = new Decrypter();
  for (const id of identities) d.addIdentity(id);
  return d;
}

function classify(store: Store, key: string, e: unknown): ArchiveError {
  if (e instanceof ArchiveError) return e;
  if (e instanceof DOMException && e.name === "AbortError") return new ArchiveError("E_ARCHIVE_FETCH", "archive: cancelled while reading " + key);
  if (e instanceof Error && e.name === "S3Error") return new ArchiveError("E_ARCHIVE_FETCH", store.redact("archive: could not read " + key + ": " + describe(e)));
  if (e instanceof Error && /no identity matched/i.test(e.message)) return new ArchiveError("E_ARCHIVE_IDENTITY", "archive: no identity in " + IDENTITY_ENV + " opens " + key + "; sealed and open objects use separate identities");
  return new ArchiveError("E_ARCHIVE_TAMPER", store.redact("archive: " + key + " failed to decrypt (corrupted or altered): " + describe(e)));
}

/** Wraps an S3 read so a pending read rejects as soon as signal aborts, not when the next chunk arrives. */
function abortable(source: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  if (!signal) return source;
  const reader = source.getReader();
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => reader.cancel().catch(() => {}));
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      signal.throwIfAborted();
      const r = await Promise.race([reader.read(), aborted]);
      if (r.done) controller.close();
      else controller.enqueue(r.value);
    },
    cancel: () => reader.cancel(),
  });
}

/** Streams one object through age decryption, hashing it, and hands each plaintext chunk to sink. */
async function readObject(store: Store, key: string, identities: string[], sink?: (chunk: Uint8Array) => unknown, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  try {
    for await (const chunk of await decrypter(identities).decrypt(abortable(store.client.file(key).stream(), signal))) {
      signal?.throwIfAborted();
      hasher.update(chunk);
      bytes += chunk.length;
      await sink?.(chunk);
    }
  } catch (e) {
    if (signal?.aborted) throw new ArchiveError("E_ARCHIVE_FETCH", "archive: cancelled while reading " + key);
    throw classify(store, key, e);
  }
  return { sha256: hasher.digest("hex"), bytes };
}

/** A path get can restore: relative, no empty, dot or backslash segments, and never under the custody marker's name at the top. */
const safePath = (p: unknown) => typeof p === "string" && p.length > 0 && !p.includes("\\") && p.split("/")[0] !== SEALED_MARKER && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

/** Decrypts the run manifest in memory and checks it against the pointer, field by field. */
export async function loadManifest(store: Store, pointer: Pointer, identities: string[], signal?: AbortSignal): Promise<Manifest> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const got = await readObject(store, pointer.manifest_object, identities, (c) => {
    size += c.length;
    if (size > MAX_MANIFEST_BYTES) throw new ArchiveError("E_ARCHIVE_TAMPER", "archive: manifest " + pointer.manifest_sha256.slice(0, 12) + " is over " + MAX_MANIFEST_BYTES + " bytes");
    chunks.push(c);
  }, signal);
  const tamper = (why: string) => new ArchiveError("E_ARCHIVE_TAMPER", "archive: manifest " + pointer.manifest_sha256.slice(0, 12) + " " + why);
  if (got.sha256 !== pointer.manifest_sha256) throw tamper("does not hash to the pointer's digest");
  let m: Manifest;
  try {
    m = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    throw tamper("is not JSON");
  }
  if (m.schema !== MANIFEST_SCHEMA || !Array.isArray(m.files)) throw tamper("is not a " + MANIFEST_SCHEMA + " manifest");
  if (m.run_id !== pointer.run_id || m.loop !== pointer.loop || m.sealed !== pointer.sealed) throw tamper("names a different run, loop or sealed flag than the pointer");
  if (m.files.length !== pointer.files.length) throw tamper("lists " + m.files.length + " files, the pointer " + pointer.files.length);
  if (m.artifacts !== undefined && !validArtifactSummary(m.artifacts)) {
    throw tamper("has an invalid artifact summary");
  }
  if (pointer.sealed) {
    if (pointer.artifacts !== undefined) {
      if (!validArtifactSummary(pointer.artifacts)) {
        throw tamper("sealed pointer has an invalid artifact summary");
      }
      if (
        !m.artifacts ||
        m.artifacts.artifact_bytes_raw !== pointer.artifacts.artifact_bytes_raw ||
        m.artifacts.artifact_bytes_compressed !== pointer.artifacts.artifact_bytes_compressed ||
        m.artifacts.artifact_sha256 !== pointer.artifacts.artifact_sha256
      ) {
        throw tamper("disagrees with the pointer's artifact summary");
      }
    }
  } else {
    if ((pointer.artifacts === undefined) !== (m.artifacts === undefined)) {
      throw tamper("disagrees with the pointer on artifact summary presence");
    }
    if (pointer.artifacts && m.artifacts) {
      if (
        m.artifacts.artifact_bytes_raw !== pointer.artifacts.artifact_bytes_raw ||
        m.artifacts.artifact_bytes_compressed !== pointer.artifacts.artifact_bytes_compressed ||
        m.artifacts.artifact_sha256 !== pointer.artifacts.artifact_sha256
      ) {
        throw tamper("disagrees with the pointer's artifact summary");
      }
    }
  }
  for (const [i, f] of m.files.entries()) {
    const p = pointer.files[i]!;
    if (!safePath(f.path)) throw tamper("has an unsafe path at file " + (i + 1));
    if (f.sha256 !== p.sha256 || (p.bytes !== undefined && f.bytes !== p.bytes) || (p.path !== undefined && p.path !== f.path)) throw tamper("disagrees with the pointer at file " + (i + 1));
    if (f.object !== objectKey(f.sha256, m.sealed)) throw tamper("names the wrong object for file " + (i + 1));
  }
  return m;
}

function custodyLine(path: string, action: string, pointer: Pointer, extra: string): void {
  const line = ["-", new Date().toISOString(), "archive", action, "run=" + pointer.run_id, "loop=" + pointer.loop, "manifest=" + pointer.manifest_sha256, "objects=" + pointer.files.length, extra, "host=" + hostname(), "pid=" + process.pid].join(" ");
  try {
    appendFileSync(path, line + "\n");
  } catch (e) {
    throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive: cannot append to the custody log " + path + ": " + describe(e));
  }
}

/** Creates dir and fails if it already exists, so cleanup only ever removes a directory this call made. */
function claimDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    throw new ArchiveError((e as { code?: string }).code === "EEXIST" ? "E_USAGE" : "E_ARCHIVE_CUSTODY", "archive get: cannot create " + dir + ": " + describe(e));
  }
}

function checkShmDir(dir: string, shmRoot: string): string {
  const target = resolve(dir);
  let root: string;
  let parent: string;
  try {
    root = realpathSync(shmRoot);
    parent = realpathSync(dirname(target));
  } catch {
    throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: sealed material decrypts only into a new directory directly under " + shmRoot);
  }
  if (parent !== root) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: sealed material decrypts only into a new directory directly under " + shmRoot + ", not " + dir);
  const canonical = join(root, basename(target));
  if (existsSync(canonical)) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: " + dir + " already exists");
  return canonical;
}

async function writeFiles(store: Store, manifest: Manifest, identities: string[], root: string, signal?: AbortSignal): Promise<void> {
  for (const f of manifest.files) {
    signal?.throwIfAborted();
    const target = join(root, ...f.path.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const writer = Bun.file(target).writer();
    const got = await readObject(store, f.object, identities, (c) => writer.write(c), signal);
    await writer.end();
    if (got.sha256 !== f.sha256 || got.bytes !== f.bytes) throw new ArchiveError("E_ARCHIVE_TAMPER", "archive get: object " + f.sha256.slice(0, 12) + " decrypted to different content");
  }
}

export interface GetOptions<T> {
  pointer: Pointer;
  dir: string;
  store: Store;
  identities: string[];
  /** CUSTODY.md to append to. Required for sealed manifests. */
  custody?: string;
  shmRoot?: string;
  /** Runs with the decrypted directory. Required for sealed manifests, whose plaintext is removed when it returns or throws. */
  use?: (dir: string) => Promise<T> | T;
  /** Aborting stops the download, skips use, and removes what was written. */
  signal?: AbortSignal;
}

/**
 * Restores a run into a new directory. Every file is re-hashed against the manifest, and any mismatch removes the
 * directory. Sealed runs decrypt only under /dev/shm, are logged to CUSTODY.md on open and on close, and are removed
 * as soon as use returns.
 */
export async function archiveGet<T>(opts: GetOptions<T>): Promise<{ dir: string; manifest: Manifest; result?: T }> {
  const { pointer, store, identities } = opts;
  const signal = opts.signal;
  if (basename(resolve(opts.dir)).startsWith(LEFTOVER_TOMBSTONE)) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: a name starting " + LEFTOVER_TOMBSTONE + " is reserved for leftovers --remove");
  if (!pointer.sealed) {
    const root = resolve(opts.dir);
    mkdirSync(dirname(root), { recursive: true });
    claimDir(root);
    let manifest: Manifest;
    try {
      manifest = await loadManifest(store, pointer, identities, signal);
      await writeFiles(store, manifest, identities, root, signal);
      signal?.throwIfAborted();
    } catch (e) {
      rmSync(root, { recursive: true, force: true });
      throw e;
    }
    return { dir: root, manifest, result: opts.use ? await opts.use(root) : undefined };
  }
  if (!opts.custody) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: a sealed manifest needs --custody <CUSTODY.md>");
  if (!opts.use) throw new ArchiveError("E_USAGE", "archive get: a sealed manifest needs a command to run; its plaintext is removed when the command exits");
  const root = checkShmDir(opts.dir, opts.shmRoot ?? SHM_ROOT);
  claimDir(root);
  let outcome = "failed";
  try {
    custodyLine(opts.custody, "get open", pointer, "into=" + root);
    writeFileSync(join(root, SEALED_MARKER), pointer.manifest_sha256 + "\npid=" + process.pid + "\nstart=" + processStart(process.pid) + "\n", { flag: "wx", mode: 0o600 });
    const manifest = await loadManifest(store, pointer, identities, signal);
    await writeFiles(store, manifest, identities, root, signal);
    signal?.throwIfAborted();
    const result = await opts.use(root);
    outcome = signal?.aborted ? "cancelled" : "ok";
    return { dir: root, manifest, result };
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
    const removed = !existsSync(root);
    custodyLine(opts.custody, "get closed", pointer, "into=" + root + " outcome=" + outcome + " removed=" + (removed ? "yes" : "NO"));
    if (!removed) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive get: could not remove " + root + "; remove it by hand and log an incident");
  }
}

export interface VerifyOptions {
  pointer: Pointer;
  store: Store;
  identities: string[];
  custody?: string;
}

/** Re-hashes every object a manifest names, in memory, and throws E_ARCHIVE_TAMPER listing every mismatch. */
export async function archiveVerify(opts: VerifyOptions): Promise<{ objects: number; bytes: number }> {
  const { pointer, store, identities } = opts;
  if (pointer.sealed) {
    if (!opts.custody) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive verify: a sealed manifest needs --custody <CUSTODY.md>");
    custodyLine(opts.custody, "verify", pointer, "into=none (hash only, no plaintext written)");
  }
  const manifest = await loadManifest(store, pointer, identities);
  const seen = new Map<string, ManifestFile>();
  for (const f of manifest.files) seen.set(f.object, f);
  const bad: string[] = [];
  let bytes = 0;
  for (const f of seen.values()) {
    try {
      const got = await readObject(store, f.object, identities);
      if (got.sha256 !== f.sha256 || got.bytes !== f.bytes) bad.push(f.sha256.slice(0, 12) + " (digest mismatch)");
      bytes += got.bytes;
    } catch (e) {
      const err = classify(store, f.object, e);
      if (err.code === "E_ARCHIVE_IDENTITY") throw err;
      bad.push(f.sha256.slice(0, 12) + " (" + err.code + ")");
    }
  }
  if (bad.length) throw new ArchiveError("E_ARCHIVE_TAMPER", "archive verify: " + bad.length + " of " + seen.size + " objects failed: " + bad.slice(0, 10).join(", ") + (bad.length > 10 ? ", ..." : ""));
  return { objects: seen.size, bytes };
}

/** The process start time from /proc, so a reused pid is not taken for the owner; empty where /proc is missing. */
function processStart(pid: number): string {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch {
    return "";
  }
}

function ownerAlive(marker: string): boolean {
  const pid = Number(/^pid=(\d+)$/m.exec(marker)?.[1]);
  const start = /^start=(\d*)$/m.exec(marker)?.[1];
  if (start && processStart(pid) !== start) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/**
 * The identity of p when it is a directory that holds a dead get's plaintext: a tombstone whose marker, if any, names no
 * live owner, or a directory whose marker is a small regular file, in exactly the form get writes, naming a dead owner.
 * Anything else, a symlinked, FIFO, partly written or live marker included, is not a leftover. Another user's leftover
 * still counts, so a check run as the wrong user reports it instead of passing: a marker this process may not read
 * (EACCES or EPERM, such as a 0700 directory or a 0600 marker another user's get wrote) is returned as unreadable, a
 * leftover that cannot be verified, never as clean.
 */
function deadSealedDir(p: string, name = basename(p)): { dev: number; ino: number; unreadable?: string } | undefined {
  try {
    const st = lstatSync(p);
    if (!st.isDirectory()) return undefined;
    let marker = "";
    try {
      const fd = openSync(join(p, SEALED_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const buf = Buffer.alloc(4096);
        if (fstatSync(fd).isFile()) marker = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EACCES" || code === "EPERM") return { dev: st.dev, ino: st.ino, unreadable: code };
    }
    const valid = MARKER_FORMAT.test(marker);
    const dead = name.startsWith(LEFTOVER_TOMBSTONE) ? !(valid && ownerAlive(marker)) : valid && !ownerAlive(marker);
    return dead ? { dev: st.dev, ino: st.ino } : undefined;
  } catch {
    return undefined;
  }
}

function scanLeftovers(shmRoot: string): { dir: string; dev: number; ino: number; unreadable?: string }[] {
  if (!existsSync(shmRoot)) return [];
  return readdirSync(shmRoot)
    .sort()
    .flatMap((name) => {
      const dir = join(shmRoot, name);
      const id = deadSealedDir(dir);
      return id ? [{ dir, ...id }] : [];
    });
}

const unverifiable = (code: string) => " (unverifiable: its marker cannot be read, " + code + "; run leftovers as root or as the user that ran get)";

/**
 * Sealed get directories left under /dev/shm by a process that died before its cleanup ran. A live owner's directory is
 * not a leftover. One whose marker this process may not read is listed too, marked unverifiable, so it is never clean.
 */
export function sealedLeftovers(shmRoot = SHM_ROOT): string[] {
  return scanLeftovers(shmRoot).map((l) => l.dir + (l.unreadable ? unverifiable(l.unreadable) : ""));
}

/**
 * Removes each leftover and logs an incident line. A directory is first renamed to a tombstone and checked again
 * there, so a restore that claims the same name meanwhile is moved back untouched, never deleted. A leftover that cannot
 * be moved or removed is logged too, the rest are still removed, and then one E_ARCHIVE_CUSTODY names every failure.
 * A directory whose marker this process may not read is never moved or deleted: it is logged and named as a failure.
 */
export function removeLeftovers(custody: string, shmRoot = SHM_ROOT): string[] {
  const removed: string[] = [];
  const failed: string[] = [];
  const log = (dir: string, gone: boolean) => {
    const line = ["-", new Date().toISOString(), "archive incident leftover", dir, "removed=" + (gone ? "yes" : "NO"), "host=" + hostname(), "pid=" + process.pid].join(" ");
    try {
      appendFileSync(custody, line + "\n");
    } catch (e) {
      throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive: cannot append to the custody log " + custody + ": " + describe(e));
    }
  };
  for (const { dir, dev, ino, unreadable } of scanLeftovers(shmRoot)) {
    if (unreadable) {
      log(dir, false);
      failed.push(dir + unverifiable(unreadable));
      continue;
    }
    const tomb = basename(dir).startsWith(LEFTOVER_TOMBSTONE) ? dir : join(shmRoot, LEFTOVER_TOMBSTONE + crypto.randomUUID());
    if (tomb !== dir) {
      try {
        renameSync(dir, tomb);
      } catch (e) {
        if (!existsSync(dir)) continue;
        log(dir, false);
        failed.push(dir + " (cannot move it: " + describe(e) + ")");
        continue;
      }
      const again = deadSealedDir(tomb, basename(dir));
      if (again?.dev !== dev || again.ino !== ino || again.unreadable) {
        try {
          renameSync(tomb, dir);
        } catch (e) {
          throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive leftovers: moved a live directory " + dir + " to " + tomb + " and could not move it back: " + describe(e));
        }
        continue;
      }
    }
    try {
      rmSync(tomb, { recursive: true, force: true });
    } catch {}
    const gone = !existsSync(tomb);
    log(dir, gone);
    if (gone) removed.push(dir);
    else failed.push(tomb + (tomb === dir ? "" : " (was " + dir + ")"));
  }
  if (failed.length) throw new ArchiveError("E_ARCHIVE_CUSTODY", "archive leftovers: removed " + removed.length + ", could not remove " + failed.length + ": " + failed.join(", ") + "; remove them by hand and log an incident");
  return removed;
}
