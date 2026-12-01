// The loop's local raw-output archive (workbench plan v2, step 1): content-addressed objects under
// <loop>/archive/objects/<first two hex>/<sha256>, and one manifest per try with paths, sha256 and byte counts. Step 4
// replaces it with the encrypted S3 archive; the manifest's digest is what the attempt log records either way.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../trial/cache.ts";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const objectPath = (archive: string, digest: string) => join(archive, "objects", digest.slice(0, 2), digest);

/** Stores bytes under a key (their sha256 by default); storing the same bytes again is a no-op, other bytes under a held key refuse. */
export function archivePut(archive: string, data: string | Buffer, key: string = sha(data)): string {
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

export const archiveHas = (archive: string, key: string, data: string | Buffer): boolean => existsSync(objectPath(archive, key)) && sha(readFileSync(objectPath(archive, key))) === sha(data);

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
