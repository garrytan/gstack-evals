import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARCHIVE_FIX,
  ArchiveError,
  LEFTOVER_TOMBSTONE,
  MAX_MANIFEST_BYTES,
  MANIFEST_SCHEMA,
  POINTER_SCHEMA,
  RECIPIENTS_FILE,
  SEALED_MARKER,
  archiveGet,
  archivePut,
  archiveVerify,
  loadManifest,
  loadRecipients,
  objectKey,
  openStore,
  parsePointer,
  parseRecipients,
  readIdentities,
  removeLeftovers,
  sealedLeftovers,
  type Pointer,
  type Recipients,
} from "../../src/archive/archive.ts";
import { CODES, isReasonCode } from "../../src/errors/codes.ts";
import { Encrypter, generateX25519Identity, identityToRecipient } from "../../src/archive/vendor/typage/index.ts";
import { startS3Stub, type S3Stub } from "./s3-stub.ts";

const REPO = join(import.meta.dir, "..", "..");
const KEY_ID = "AKIATESTARCHIVEKEY0001";
const SECRET = ["stub", "archive", "signing", "value", "9f2c7b1e"].join("-");
const BUCKET = "archive-test-bucket";

let stub: S3Stub;
let env: Record<string, string>;
let sealedId: string;
let openId: string;
let recipients: Recipients;
let work: string;

const shmDir = () => join("/dev/shm", "gstack-evals-archive-test-" + crypto.randomUUID());
const store = () => openStore(env);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ArchiveError ? e.code : "not-archive-error: " + String(e);
  }
  return "resolved";
};

function makeRun(name: string, files: Record<string, string | Uint8Array>): string {
  const dir = join(work, name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

function bigFile(bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(i + 65536, bytes)));
  return out;
}

async function put(dir: string, sealed: boolean, runId = "run-" + crypto.randomUUID().slice(0, 8)): Promise<Pointer> {
  return archivePut({ dir, runId, loop: "review/try-0", sealed, store: store(), recipients, env });
}

// The stub serves from this process, so the CLI runs asynchronously; a blocking spawn would never get an answer.
async function run(args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", join(REPO, "src/archive/cli.ts"), ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env, ...extra }, cwd: work, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

function cliRecipients(name: string): string {
  const file = join(work, name);
  writeFileSync(file, "sealed " + recipients.sealed[0] + "\nopen " + recipients.open[0] + "\n");
  return file;
}

const errorOf = async (p: Promise<unknown>) => (await p.then(() => undefined, (e) => e)) as ArchiveError;

/** A marker exactly as archiveGet writes it, for a pid that has already exited. */
async function deadMarker(): Promise<string> {
  const p = Bun.spawn(["true"]);
  await p.exited;
  return "ab".repeat(32) + "\npid=" + p.pid + "\nstart=\n";
}

/** Live unless gone from /proc or a zombie waiting to be reaped. */
async function exits(pid: number): Promise<boolean> {
  const alive = () => {
    try {
      return readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1]![0] !== "Z";
    } catch {
      return false;
    }
  };
  const started = Date.now();
  while (alive() && Date.now() - started < 5_000) await Bun.sleep(50);
  return !alive();
}

beforeAll(async () => {
  stub = startS3Stub(KEY_ID, BUCKET);
  env = {
    EVAL_ARCHIVE_S3_ENDPOINT: stub.url,
    EVAL_ARCHIVE_S3_BUCKET: BUCKET,
    EVAL_ARCHIVE_S3_REGION: "auto",
    EVAL_ARCHIVE_S3_ACCESS_KEY_ID: KEY_ID,
    EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY: SECRET,
  };
  sealedId = await generateX25519Identity();
  openId = await generateX25519Identity();
  recipients = { sealed: [await identityToRecipient(sealedId)], open: [await identityToRecipient(openId)] };
  work = mkdtempSync(join(tmpdir(), "archive-test-"));
});

afterAll(() => {
  stub.stop();
  rmSync(work, { recursive: true, force: true });
});

describe("put, get and verify", () => {
  test("a run round-trips byte for byte through streamed, multipart, encrypted uploads", async () => {
    const big = bigFile(19 * 1024 * 1024 + 123);
    const dir = makeRun("roundtrip", { "transcript.jsonl": '{"turn":1}\n', "diffs/a.patch": "--- a\n+++ b\n", "meter/journal.bin": big, "dup.txt": '{"turn":1}\n' });
    const before = stub.requests.length;
    const pointer = await put(dir, false);
    const reqs = stub.requests.slice(before);
    expect(reqs.filter((r) => r.method === "POST" && r.query.includes("uploads")).length).toBe(1);
    expect(reqs.filter((r) => r.method === "PUT" && r.query.includes("partNumber")).length).toBeGreaterThanOrEqual(2);
    expect(pointer.files.map((f) => f.path)).toEqual(["diffs/a.patch", "dup.txt", "meter/journal.bin", "transcript.jsonl"]);
    const sha = new Bun.CryptoHasher("sha256").update(big).digest("hex");
    const blob = stub.blobs.get(objectKey(sha, false))!;
    expect(blob).toBeDefined();
    expect(new TextDecoder().decode(blob.subarray(0, 22))).toBe("age-encryption.org/v1\n");
    expect(Buffer.from(blob).includes(Buffer.from(big.subarray(0, 4096)))).toBe(false);
    for (const f of pointer.files) expect(stub.blobs.has(objectKey(f.sha256, false))).toBe(true);
    expect(stub.blobs.has(pointer.manifest_object)).toBe(true);

    const out = join(work, "roundtrip-out");
    await archiveGet({ pointer, dir: out, store: store(), identities: [openId] });
    expect(Buffer.compare(readFileSync(join(out, "meter/journal.bin")), Buffer.from(big))).toBe(0);
    expect(readFileSync(join(out, "diffs/a.patch"), "utf8")).toBe("--- a\n+++ b\n");
    expect(readFileSync(join(out, "dup.txt"), "utf8")).toBe('{"turn":1}\n');
    expect(await archiveVerify({ pointer, store: store(), identities: [openId] })).toEqual({ objects: 3, bytes: big.length + 11 + 12 });
  }, 60_000);

  test("object keys are the sha256 of the plaintext, and sealed objects have their own prefix", () => {
    const sha = "ab".repeat(32);
    expect(objectKey(sha, false)).toBe("objects/ab/" + sha + ".age");
    expect(objectKey(sha, true)).toBe("sealed/objects/ab/" + sha + ".age");
  });

  test("sealed pointers carry digests only; the manifest in the bucket is encrypted", async () => {
    const pointer = await put(makeRun("sealed-pointer", { "held-out/answer-key.txt": "the answer is 42\n" }), true);
    expect(pointer.sealed).toBe(true);
    expect(JSON.stringify(pointer)).not.toContain("answer-key");
    expect(pointer.files[0]).toEqual({ sha256: expect.any(String) });
    expect(pointer.manifest_object.startsWith("sealed/objects/")).toBe(true);
    expect(Buffer.from(stub.blobs.get(pointer.manifest_object)!).includes(Buffer.from("answer-key"))).toBe(false);
    const manifest = await loadManifest(store(), pointer, [sealedId]);
    expect(manifest.files[0]!.path).toBe("held-out/answer-key.txt");
  });
});

test("put refuses a file name that is not valid UTF-8, before uploading anything", async () => {
  const dir = makeRun("bad-utf8", { "ok.txt": "fine\n" });
  writeFileSync(Buffer.concat([Buffer.from(dir + "/bad-"), Buffer.from([0xff, 0xfe]), Buffer.from(".txt")]), "bytes\n");
  const before = stub.requests.length;
  expect(await code(put(dir, false))).toBe("E_USAGE");
  expect(stub.requests.length).toBe(before);
});

test("an oversized manifest fails as tamper instead of filling memory", async () => {
  const pointer = await put(makeRun("big-manifest", { "a.txt": "alpha\n" }), false);
  const enc = new Encrypter();
  enc.addRecipient(recipients.open[0]!);
  const huge = new Uint8Array(65 * 1024 * 1024);
  stub.blobs.set(pointer.manifest_object, await enc.encrypt(huge));
  expect(await code(archiveVerify({ pointer, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
}, 60_000);

test("put refuses a path get could not restore, before uploading anything", async () => {
  const dir = makeRun("unsafe-path", { "ok.txt": "fine\n", "a\\b.txt": "backslash\n" });
  const before = stub.requests.length;
  expect(await code(put(dir, false))).toBe("E_USAGE");
  expect(stub.requests.length).toBe(before);
});

describe("tamper detection fails closed", () => {
  test("a corrupted blob fails verify and get, and get leaves no directory", async () => {
    const pointer = await put(makeRun("tamper-blob", { "a.txt": "alpha\n", "b.txt": "bravo\n" }), false);
    const key = objectKey(pointer.files[0]!.sha256, false);
    const good = stub.blobs.get(key)!;
    const bad = new Uint8Array(good);
    bad[bad.length - 3]! ^= 0x01;
    stub.blobs.set(key, bad);
    expect(await code(archiveVerify({ pointer, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    const out = join(work, "tamper-blob-out");
    expect(await code(archiveGet({ pointer, dir: out, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    expect(existsSync(out)).toBe(false);
    stub.blobs.set(key, good);
  });

  test("a validly encrypted object with other content fails on its digest", async () => {
    const pointer = await put(makeRun("tamper-swap", { "a.txt": "alpha\n" }), false);
    const enc = new Encrypter();
    enc.addRecipient(recipients.open[0]!);
    stub.blobs.set(objectKey(pointer.files[0]!.sha256, false), await enc.encrypt("not alpha\n"));
    expect(await code(archiveVerify({ pointer, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    const out = join(work, "tamper-swap-out");
    expect(await code(archiveGet({ pointer, dir: out, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    expect(existsSync(out)).toBe(false);
  });

  test("a pointer that disagrees with its manifest fails before any file is written", async () => {
    const pointer = await put(makeRun("tamper-manifest", { "a.txt": "alpha\n", "b.txt": "bravo\n" }), false);
    const variants: Pointer[] = [
      { ...pointer, files: pointer.files.map((f, i) => (i === 0 ? { ...f, bytes: f.bytes! + 1 } : f)) },
      { ...pointer, files: pointer.files.map((f, i) => (i === 1 ? { ...f, path: "c.txt" } : f)) },
      { ...pointer, files: pointer.files.slice(1) },
      { ...pointer, run_id: "another-run" },
      { ...pointer, loop: "another-loop" },
    ];
    for (const v of variants) {
      const out = join(work, "tamper-manifest-out");
      expect(await code(archiveGet({ pointer: v, dir: out, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
      expect(existsSync(out)).toBe(false);
      expect(await code(archiveVerify({ pointer: v, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    }
    const other = await put(makeRun("tamper-manifest-2", { "z.txt": "zulu\n" }), false);
    const swapped = { ...pointer, manifest_sha256: other.manifest_sha256, manifest_object: other.manifest_object };
    expect(await code(archiveVerify({ pointer: swapped, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_TAMPER");
    expect(() => parsePointer(JSON.stringify({ ...pointer, manifest_object: objectKey(pointer.manifest_sha256, true) }))).toThrow(ArchiveError);
    expect(() => parsePointer(JSON.stringify({ ...pointer, sealed: true }))).toThrow(ArchiveError);
    expect(() => parsePointer(JSON.stringify({ ...pointer, run_id: "x\n- forged custody line" }))).toThrow(ArchiveError);
  });

  test("a sealed manifest relabelled as open is refused", async () => {
    const pointer = await put(makeRun("relabel", { "k.txt": "key\n" }), true);
    const relabelled: Pointer = { ...pointer, sealed: false, manifest_object: objectKey(pointer.manifest_sha256, false), files: pointer.files.map((f) => ({ ...f, path: "k.txt" })) };
    stub.blobs.set(relabelled.manifest_object, stub.blobs.get(pointer.manifest_object)!);
    const out = join(work, "relabel-out");
    expect(await code(archiveGet({ pointer: relabelled, dir: out, store: store(), identities: [sealedId] }))).toBe("E_ARCHIVE_TAMPER");
    expect(existsSync(out)).toBe(false);
  });
});

describe("restores own only the directory they create", () => {
  test("an open get into an existing directory refuses and leaves it as it was", async () => {
    const pointer = await put(makeRun("own-open", { "a.txt": "alpha\n" }), false);
    const existing = join(work, "own-open-existing");
    mkdirSync(existing);
    writeFileSync(join(existing, "keep.txt"), "keep\n");
    expect(await code(archiveGet({ pointer, dir: existing, store: store(), identities: [openId] }))).toBe("E_USAGE");
    expect(readdirSync(existing)).toEqual(["keep.txt"]);
  });

  test("a cancelled get skips use and removes what it wrote, open and sealed", async () => {
    const open = await put(makeRun("cancel-open", { "a.txt": "alpha\n", "b.txt": "bravo\n" }), false);
    const sealed = await put(makeRun("cancel-sealed", { "a.txt": "alpha\n" }), true);
    let used = 0;
    const use = () => ++used;
    const openDir = join(work, "cancel-open-out");
    expect(await code(archiveGet({ pointer: open, dir: openDir, store: store(), identities: [openId], use, signal: AbortSignal.abort() }))).toBe("E_ARCHIVE_FETCH");
    expect(existsSync(openDir)).toBe(false);
    const custody = join(work, "CUSTODY-cancel.md");
    const sealedDir = shmDir();
    expect(await code(archiveGet({ pointer: sealed, dir: sealedDir, store: store(), identities: [sealedId], custody, use, signal: AbortSignal.abort() }))).toBe("E_ARCHIVE_FETCH");
    expect(existsSync(sealedDir)).toBe(false);
    expect(used).toBe(0);
    expect(readFileSync(custody, "utf8")).toContain("outcome=failed removed=yes");
  });

  test("aborting while an S3 read is stalled rejects at once", async () => {
    const pointer = await put(makeRun("stall", { "a.txt": "alpha\n" }), false);
    stub.stallMs = 5_000;
    const cancel = new AbortController();
    const started = Date.now();
    setTimeout(() => cancel.abort(), 200);
    const dir = join(work, "stall-out");
    try {
      expect(await code(archiveGet({ pointer, dir, store: store(), identities: [openId], signal: cancel.signal }))).toBe("E_ARCHIVE_FETCH");
    } finally {
      stub.stallMs = 0;
    }
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(existsSync(dir)).toBe(false);
  });

  test("an identity that does not parse is refused without echoing it", () => {
    const broken = openId.slice(0, -6) + "qqqqqq";
    let err: unknown;
    try {
      readIdentities({ EVAL_ARCHIVE_AGE_IDENTITY: broken });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ArchiveError);
    expect((err as ArchiveError).code).toBe("E_ARCHIVE_IDENTITY");
    expect((err as ArchiveError).message).not.toContain(broken.slice(20, 40));
  });
});

describe("sealed and open recipients stay separate", () => {
  test("each set opens only with its own identity", async () => {
    const sealed = await put(makeRun("sep-sealed", { "s.txt": "sealed body\n" }), true);
    const open = await put(makeRun("sep-open", { "o.txt": "open body\n" }), false);
    expect(await code(archiveVerify({ pointer: sealed, store: store(), identities: [openId], custody: join(work, "CUSTODY-sep.md") }))).toBe("E_ARCHIVE_IDENTITY");
    expect(await code(archiveVerify({ pointer: open, store: store(), identities: [sealedId] }))).toBe("E_ARCHIVE_IDENTITY");
    expect(await archiveVerify({ pointer: sealed, store: store(), identities: [sealedId], custody: join(work, "CUSTODY-sep.md") })).toEqual({ objects: 1, bytes: 12 });
    expect(await archiveVerify({ pointer: open, store: store(), identities: [openId] })).toEqual({ objects: 1, bytes: 10 });
  });

  test("the same bytes in a sealed and an open run land in two objects", async () => {
    const sealed = await put(makeRun("same-sealed", { "x.txt": "shared\n" }), true);
    const open = await put(makeRun("same-open", { "x.txt": "shared\n" }), false);
    expect(sealed.files[0]!.sha256).toBe(open.files[0]!.sha256);
    expect(await archiveVerify({ pointer: open, store: store(), identities: [openId] })).toEqual({ objects: 1, bytes: 7 });
    expect(await archiveVerify({ pointer: sealed, store: store(), identities: [sealedId], custody: join(work, "CUSTODY-same.md") })).toEqual({ objects: 1, bytes: 7 });
  });

  test("the recipients file refuses private keys, shared recipients and bad lines", () => {
    const r = recipients.sealed[0]!;
    expect(parseRecipients("# comment\n\nsealed " + r + "\nopen " + recipients.open[0] + "\n")).toEqual(recipients);
    for (const bad of ["sealed " + r + "\nopen " + r, "open " + openId, "# " + sealedId, "public " + r, "sealed age1notavalidrecipient", "sealed " + r + " extra"]) {
      expect(() => parseRecipients(bad)).toThrow(ArchiveError);
    }
  });

  test("the committed recipients file holds no private key and parses into two separate, filled sets", () => {
    const text = readFileSync(RECIPIENTS_FILE, "utf8");
    expect(text).not.toMatch(/AGE-SECRET-KEY-/i);
    const committed = parseRecipients(text);
    expect(committed.open.length).toBe(2);
    expect(committed.sealed.length).toBe(2);
    expect(new Set([...committed.open, ...committed.sealed]).size).toBe(4);
    for (const r of [...committed.open, ...committed.sealed]) expect(r).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
  });

  test("put refuses an empty set and a host that holds the identity", async () => {
    const dir = makeRun("refuse", { "a.txt": "a\n" });
    expect(await code(archivePut({ dir, runId: "r1", loop: "l", sealed: true, store: store(), recipients: { sealed: [], open: recipients.open }, env }))).toBe("E_ARCHIVE_RECIPIENTS");
    expect(await code(archivePut({ dir, runId: "r1", loop: "l", sealed: false, store: store(), recipients, env: { ...env, EVAL_ARCHIVE_AGE_IDENTITY: openId } }))).toBe("E_ARCHIVE_IDENTITY");
  });
});

describe("sealed decrypts stay in /dev/shm and are logged", () => {
  test("a sealed get decrypts under /dev/shm, removes the plaintext after use, and logs open and close", async () => {
    const pointer = await put(makeRun("shm", { "answers/one.txt": "first\n", "two.txt": "second\n" }), true);
    const custody = join(work, "CUSTODY-shm.md");
    const dir = shmDir();
    let seen: string[] = [];
    const { result } = await archiveGet({
      pointer,
      dir,
      store: store(),
      identities: [sealedId],
      custody,
      use: (root) => {
        seen = readdirSync(root, { recursive: true }).map(String).sort();
        expect(readFileSync(join(root, "answers/one.txt"), "utf8")).toBe("first\n");
        return 7;
      },
    });
    expect(result).toBe(7);
    expect(seen).toEqual([SEALED_MARKER, "answers", "answers/one.txt", "two.txt"]);
    expect(existsSync(dir)).toBe(false);
    const lines = readFileSync(custody, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("archive get open run=" + pointer.run_id);
    expect(lines[0]).toContain("manifest=" + pointer.manifest_sha256);
    expect(lines[0]).toContain("into=" + dir);
    expect(lines[1]).toContain("archive get closed");
    expect(lines[1]).toContain("outcome=ok removed=yes");
  });

  test("a sealed get through a symlinked parent writes into the canonical /dev/shm path", async () => {
    const pointer = await put(makeRun("shm-link", { "a.txt": "alpha\n" }), true);
    const link = join(work, "shm-symlink");
    symlinkSync("/dev/shm", link);
    const name = "gstack-evals-archive-test-" + crypto.randomUUID();
    let seen = "";
    await archiveGet({ pointer, dir: join(link, name), store: store(), identities: [sealedId], custody: join(work, "CUSTODY-link.md"), use: (root) => (seen = root) });
    expect(seen).toBe(join("/dev/shm", name));
    expect(existsSync(join("/dev/shm", name))).toBe(false);
  });

  test("the plaintext is removed and the close logged when use throws", async () => {
    const pointer = await put(makeRun("shm-throw", { "a.txt": "a\n" }), true);
    const custody = join(work, "CUSTODY-throw.md");
    const dir = shmDir();
    expect(await code(archiveGet({ pointer, dir, store: store(), identities: [sealedId], custody, use: () => { throw new Error("re-score crashed"); } }))).toBe("not-archive-error: Error: re-score crashed");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(custody, "utf8")).toContain("outcome=failed removed=yes");
  });

  test("a tampered sealed object leaves nothing in /dev/shm", async () => {
    const pointer = await put(makeRun("shm-tamper", { "a.txt": "alpha\n" }), true);
    const key = objectKey(pointer.files[0]!.sha256, true);
    const bad = new Uint8Array(stub.blobs.get(key)!);
    bad[bad.length - 1]! ^= 0xff;
    stub.blobs.set(key, bad);
    const custody = join(work, "CUSTODY-tamper.md");
    const dir = shmDir();
    expect(await code(archiveGet({ pointer, dir, store: store(), identities: [sealedId], custody, use: () => 0 }))).toBe("E_ARCHIVE_TAMPER");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(custody, "utf8")).toContain("outcome=failed removed=yes");
  });

  test("sealed get refuses without custody, outside /dev/shm, without a use, and into an existing directory", async () => {
    const pointer = await put(makeRun("shm-refuse", { "a.txt": "a\n" }), true);
    const custody = join(work, "CUSTODY-refuse.md");
    const base = { pointer, store: store(), identities: [sealedId], use: () => 0 };
    expect(await code(archiveGet({ ...base, dir: shmDir() }))).toBe("E_ARCHIVE_CUSTODY");
    expect(await code(archiveGet({ ...base, dir: join(work, "on-disk"), custody }))).toBe("E_ARCHIVE_CUSTODY");
    expect(await code(archiveGet({ ...base, dir: join(shmDir(), "nested"), custody }))).toBe("E_ARCHIVE_CUSTODY");
    expect(await code(archiveGet({ pointer, store: store(), identities: [sealedId], dir: shmDir(), custody }))).toBe("E_USAGE");
    const existing = shmDir();
    mkdirSync(existing);
    expect(await code(archiveGet({ ...base, dir: existing, custody }))).toBe("E_ARCHIVE_CUSTODY");
    rmSync(existing, { recursive: true });
    expect(existsSync(join(work, "on-disk"))).toBe(false);
    expect(existsSync(custody)).toBe(false);
  });

  test("sealed verify logs a hash-only line and needs custody", async () => {
    const pointer = await put(makeRun("verify-custody", { "a.txt": "a\n" }), true);
    expect(await code(archiveVerify({ pointer, store: store(), identities: [sealedId] }))).toBe("E_ARCHIVE_CUSTODY");
    const custody = join(work, "CUSTODY-verify.md");
    await archiveVerify({ pointer, store: store(), identities: [sealedId], custody });
    expect(readFileSync(custody, "utf8")).toContain("archive verify run=" + pointer.run_id);
    expect(readFileSync(custody, "utf8")).toContain("hash only, no plaintext written");
  });

  test("leftovers finds a marked directory a dead process left, and removes it with an incident line", async () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-root-"));
    try {
      mkdirSync(join(root, "left"));
      writeFileSync(join(root, "left", SEALED_MARKER), await deadMarker());
      writeFileSync(join(root, "left", "plain.txt"), "secret\n");
      mkdirSync(join(root, "unrelated"));
      mkdirSync(join(root, "live"));
      const stat = readFileSync("/proc/self/stat", "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      writeFileSync(join(root, "live", SEALED_MARKER), "ab".repeat(32) + "\npid=" + process.pid + "\nstart=" + start + "\n");
      mkdirSync(join(root, "reused"));
      writeFileSync(join(root, "reused", SEALED_MARKER), "ab".repeat(32) + "\npid=" + process.pid + "\nstart=1\n");
      expect(sealedLeftovers(root)).toEqual([join(root, "left"), join(root, "reused")]);
      const custody = join(work, "CUSTODY-leftover.md");
      expect(removeLeftovers(custody, root)).toEqual([join(root, "left"), join(root, "reused")]);
      expect(existsSync(join(root, "left"))).toBe(false);
      expect(existsSync(join(root, "unrelated"))).toBe(true);
      expect(existsSync(join(root, "live"))).toBe(true);
      expect(readFileSync(custody, "utf8")).toContain("archive incident leftover " + join(root, "left") + " removed=yes");
      expect(readdirSync(root).filter((n) => n.startsWith(LEFTOVER_TOMBSTONE))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("put-only credentials", () => {
  test("put works when reads are denied and sends no DeleteObject", async () => {
    stub.putOnly = true;
    try {
      const before = stub.requests.length;
      const pointer = await put(makeRun("put-only", { "a.txt": "a\n", "big.bin": bigFile(9 * 1024 * 1024) }), false);
      const reqs = stub.requests.slice(before);
      expect(reqs.every((r) => r.method === "PUT" || r.method === "POST")).toBe(true);
      expect(reqs.filter((r) => r.method === "DELETE").length).toBe(0);
      expect(await code(archiveVerify({ pointer, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_FETCH");
    } finally {
      stub.putOnly = false;
    }
  }, 30_000);

  test("a failed upload fails the put loudly, writes no manifest and deletes no object", async () => {
    const dir = makeRun("fail", { "a.txt": "first file\n", "b.txt": "second file\n" });
    const failing = objectKey(new Bun.CryptoHasher("sha256").update("second file\n").digest("hex"), false);
    stub.failKeys.add(failing);
    const before = stub.requests.length;
    const blobsBefore = stub.blobs.size;
    try {
      const err = await archivePut({ dir, runId: "fail-run", loop: "l", sealed: false, store: store(), recipients, env }).catch((e) => e);
      expect(err).toBeInstanceOf(ArchiveError);
      expect(err.code).toBe("E_ARCHIVE_UPLOAD");
      expect(err.message).toContain(failing);
      expect(err.message).not.toContain(KEY_ID);
      expect(err.message).not.toContain(SECRET);
      expect(stub.blobs.size).toBe(blobsBefore + 1);
      expect(stub.requests.slice(before).filter((r) => r.method === "DELETE" && !r.query.includes("uploadId")).length).toBe(0);
    } finally {
      stub.failKeys.delete(failing);
    }
  }, 30_000);

  test("no request in the whole suite was a DeleteObject", () => {
    expect(stub.requests.filter((r) => r.method === "DELETE" && !r.query.includes("uploadId"))).toEqual([]);
  });
});

describe("credentials never leave by name or value", () => {
  const secrets = () => [KEY_ID, SECRET, stub.url, BUCKET];

  test("stdout, stderr, pointers and manifests never hold a credential value", async () => {
    const recFile = join(work, "recipients-cli.txt");
    writeFileSync(recFile, "sealed " + recipients.sealed[0] + "\nopen " + recipients.open[0] + "\n");
    const dir = makeRun("cli", { "a.txt": "cli file\n", "b.txt": "cli second\n" });
    const pointerFile = join(work, "cli-pointer.json");
    const outputs: string[] = [];
    const ok = await run(["put", dir, "--run", "cli-run", "--loop", "review", "--recipients", recFile, "--out", pointerFile]);
    outputs.push(ok.out, ok.err);
    expect(ok.code).toBe(0);
    const pointer = parsePointer(readFileSync(pointerFile, "utf8"));
    outputs.push(readFileSync(pointerFile, "utf8"));
    outputs.push(JSON.stringify(await loadManifest(store(), pointer, [openId])));

    const got = await run(["get", pointerFile, join(work, "cli-out")], { EVAL_ARCHIVE_AGE_IDENTITY: openId });
    outputs.push(got.out, got.err);
    expect(got.code).toBe(0);
    expect(readFileSync(join(work, "cli-out", "b.txt"), "utf8")).toBe("cli second\n");
    const verify = await run(["verify", pointerFile], { EVAL_ARCHIVE_AGE_IDENTITY: openId });
    outputs.push(verify.out, verify.err);
    expect(verify.out).toContain("archive verify: ok, 2 objects");

    const failing = objectKey(new Bun.CryptoHasher("sha256").update("cli second\n").digest("hex"), false);
    stub.failKeys.add(failing);
    const failed = await run(["put", dir, "--run", "cli-run-2", "--loop", "review", "--recipients", recFile]);
    stub.failKeys.delete(failing);
    outputs.push(failed.out, failed.err);
    expect(failed.code).toBe(2);
    expect(failed.err).toStartWith("E_ARCHIVE_UPLOAD ");
    expect(failed.err).toContain("<EVAL_ARCHIVE_S3_ACCESS_KEY_ID>");
    expect(failed.err.trim().split("\n").every((l) => l.startsWith("E_ARCHIVE_UPLOAD "))).toBe(true);

    stub.putOnly = true;
    const denied = await run(["verify", pointerFile], { EVAL_ARCHIVE_AGE_IDENTITY: openId });
    stub.putOnly = false;
    outputs.push(denied.out, denied.err);
    expect(denied.err).toStartWith("E_ARCHIVE_FETCH ");

    const hostHasId = await run(["put", dir, "--run", "r", "--loop", "l", "--recipients", recFile], { EVAL_ARCHIVE_AGE_IDENTITY: openId });
    outputs.push(hostHasId.out, hostHasId.err);
    expect(hostHasId.err).toStartWith("E_ARCHIVE_IDENTITY ");

    const all = outputs.join("\n");
    for (const s of [...secrets(), openId, sealedId]) expect([s.slice(0, 12), all.includes(s)]).toEqual([s.slice(0, 12), false]);
  }, 60_000);

  test("SIGTERM during a sealed CLI get stops the command, removes the plaintext and exits 130", async () => {
    const recFile = join(work, "recipients-cli-term.txt");
    writeFileSync(recFile, "sealed " + recipients.sealed[0] + "\nopen " + recipients.open[0] + "\n");
    const dir = makeRun("cli-term", { "held.txt": "held\n" });
    const pointerFile = join(work, "cli-term-pointer.json");
    expect((await run(["put", dir, "--run", "cli-term", "--loop", "review", "--sealed", "--recipients", recFile, "--out", pointerFile])).code).toBe(0);
    const target = shmDir();
    const custody = join(work, "CUSTODY-term.md");
    const running = join(work, "cli-term-running");
    const proc = Bun.spawn(["bun", join(REPO, "src/archive/cli.ts"), "get", pointerFile, target, "--custody", custody, "--", "sh", "-c", 'touch "$1" && exec sleep 30', "sh", running], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env, EVAL_ARCHIVE_AGE_IDENTITY: sealedId }, cwd: work, stdout: "pipe", stderr: "pipe" });
    const started = Date.now();
    while (!existsSync(running) && Date.now() - started < 10_000) await Bun.sleep(50);
    expect(existsSync(join(target, "held.txt"))).toBe(true);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(130);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(custody, "utf8")).toContain("archive get closed");
    expect(readFileSync(custody, "utf8")).toContain("outcome=cancelled removed=yes");
  }, 30_000);

  test("a command that ignores SIGTERM is killed, so the plaintext does not outlive the cancel", async () => {
    const recFile = join(work, "recipients-cli-kill.txt");
    writeFileSync(recFile, "sealed " + recipients.sealed[0] + "\nopen " + recipients.open[0] + "\n");
    const dir = makeRun("cli-kill", { "held.txt": "held\n" });
    const pointerFile = join(work, "cli-kill-pointer.json");
    expect((await run(["put", dir, "--run", "cli-kill", "--loop", "review", "--sealed", "--recipients", recFile, "--out", pointerFile])).code).toBe(0);
    const target = shmDir();
    const proc = Bun.spawn(["bun", join(REPO, "src/archive/cli.ts"), "get", pointerFile, target, "--custody", join(work, "CUSTODY-kill.md"), "--", "bun", "-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000);"], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env, EVAL_ARCHIVE_AGE_IDENTITY: sealedId }, cwd: work, stdout: "pipe", stderr: "pipe" });
    const started = Date.now();
    while (!existsSync(join(target, "held.txt")) && Date.now() - started < 10_000) await Bun.sleep(50);
    await Bun.sleep(500);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(130);
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(existsSync(target)).toBe(false);
  }, 40_000);

  test("a missing variable is named, never valued", () => {
    const p = Bun.spawnSync(["bun", join(REPO, "src/archive/cli.ts"), "put", work, "--run", "r", "--loop", "l"], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, EVAL_ARCHIVE_S3_ACCESS_KEY_ID: KEY_ID }, cwd: work });
    const err = p.stderr.toString();
    expect(p.exitCode).toBe(2);
    expect(err).toStartWith("E_");
    expect(err).not.toContain(KEY_ID);
  });

  test("a sealed get through the CLI hands the command the plaintext but none of the archive variables, then removes it", async () => {
    const recFile = join(work, "recipients-cli-sealed.txt");
    writeFileSync(recFile, "sealed " + recipients.sealed[0] + "\nopen " + recipients.open[0] + "\n");
    const dir = makeRun("cli-sealed", { "held/out.txt": "held out\n" });
    const pointerFile = join(work, "cli-sealed-pointer.json");
    expect((await run(["put", dir, "--run", "cli-sealed", "--loop", "review", "--sealed", "--recipients", recFile, "--out", pointerFile])).code).toBe(0);
    expect(statSync(pointerFile).mode & 0o077).toBe(0);
    const target = shmDir();
    const custody = join(work, "CUSTODY-cli.md");
    const probe = "const d = process.env.EVAL_ARCHIVE_PLAINTEXT_DIR; console.log(JSON.stringify({ names: Object.keys(process.env).filter((k) => k.startsWith('EVAL_ARCHIVE_')), body: require('fs').readFileSync(d + '/held/out.txt', 'utf8') })); process.exit(3);";
    const got = await run(["get", pointerFile, target, "--custody", custody, "--", "bun", "-e", probe], { EVAL_ARCHIVE_AGE_IDENTITY: sealedId });
    expect(got.code).toBe(3);
    expect(JSON.parse(got.out.trim())).toEqual({ names: ["EVAL_ARCHIVE_PLAINTEXT_DIR"], body: "held out\n" });
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(custody, "utf8")).toContain("outcome=ok removed=yes");
    const noCmd = await run(["get", pointerFile, shmDir(), "--custody", custody], { EVAL_ARCHIVE_AGE_IDENTITY: sealedId });
    expect(noCmd.code).toBe(2);
    expect(noCmd.err).toStartWith("E_USAGE ");
    const existing = shmDir();
    mkdirSync(existing);
    writeFileSync(join(existing, "keep.txt"), "not ours\n");
    const refused = await run(["get", pointerFile, existing, "--custody", custody, "--", "true"], { EVAL_ARCHIVE_AGE_IDENTITY: sealedId });
    expect(refused.err).toStartWith("E_ARCHIVE_CUSTODY ");
    expect(readFileSync(join(existing, "keep.txt"), "utf8")).toBe("not ours\n");
    rmSync(existing, { recursive: true });
  }, 30_000);
});

describe("sealed put errors never name a file or directory", () => {
  test("a symlink and a non-UTF-8 name are refused by name for an open run and without one for a sealed run", async () => {
    for (const sealed of [false, true]) {
      const dir = makeRun("redact-link-" + sealed, { "ok.txt": "fine\n" });
      symlinkSync("/etc/hostname", join(dir, "held-out-answer-link"));
      const linkErr = await errorOf(put(dir, sealed));
      expect(linkErr.code).toBe("E_USAGE");
      expect(linkErr.message.includes("held-out-answer-link")).toBe(!sealed);

      const dir2 = makeRun("redact-utf8-" + sealed, { "held-out-secret-dir/ok.txt": "fine\n" });
      writeFileSync(Buffer.concat([Buffer.from(dir2 + "/held-out-secret-dir/bad-"), Buffer.from([0xff]), Buffer.from(".txt")]), "bytes\n");
      const utf8Err = await errorOf(put(dir2, sealed));
      expect(utf8Err.code).toBe("E_USAGE");
      expect(utf8Err.message.includes("held-out-secret-dir")).toBe(!sealed);
    }
  });

  test("a file removed or replaced after the listing is named by its place for a sealed run, by path for an open one", async () => {
    for (const sealed of [false, true]) {
      for (const how of ["removed", "replaced"] as const) {
        const dir = makeRun("redact-race-" + how + "-" + sealed, { "a.txt": "first " + how + sealed + "\n", "b-held-out-answer.txt": "second\n" });
        const victim = join(dir, "b-held-out-answer.txt");
        stub.onRequest = () => {
          stub.onRequest = undefined;
          if (how === "removed") unlinkSync(victim);
          else {
            writeFileSync(victim + ".new", "swapped\n");
            renameSync(victim + ".new", victim);
          }
        };
        const err = await errorOf(put(dir, sealed));
        stub.onRequest = undefined;
        expect(err.code).toBe("E_USAGE");
        expect(err.message.includes("b-held-out-answer")).toBe(!sealed);
        if (sealed) expect(err.message).toBe("archive put: " + (how === "removed" ? "cannot open file 2: ENOENT" : "file 2 was replaced while it was being archived"));
      }
    }
  });

  test("a sealed put of a missing directory does not name it", async () => {
    const missing = join(work, "held-out-missing-run");
    expect((await errorOf(put(missing, true))).message).not.toContain("held-out-missing");
    expect((await errorOf(put(missing, false))).message).toContain("held-out-missing");
  });

  test("the CLI's stderr for a failed sealed put holds no name from the run", async () => {
    const dir = makeRun("redact-cli", { "ok.txt": "fine\n" });
    symlinkSync("/etc/hostname", join(dir, "held-out-cli-link"));
    const got = await run(["put", dir, "--run", "redact-cli", "--loop", "review", "--sealed", "--recipients", cliRecipients("recipients-redact.txt")]);
    expect(got.code).toBe(2);
    expect(got.err).toStartWith("E_USAGE ");
    expect(got.err).not.toContain("held-out-cli-link");
  });
});

describe("the custody marker's name is reserved", () => {
  test("put refuses a run with a top-level marker file or directory, sealed or open, before uploading anything", async () => {
    for (const sealed of [false, true]) {
      for (const [kind, path] of [["file", SEALED_MARKER], ["dir", SEALED_MARKER + "/x.txt"]]) {
        const dir = makeRun("marker-" + kind + "-" + sealed, { "a.txt": "alpha\n", [path!]: "not a marker\n" });
        const before = stub.requests.length;
        expect(await code(put(dir, sealed))).toBe("E_USAGE");
        expect(stub.requests.length).toBe(before);
      }
    }
    const nested = await put(makeRun("marker-nested", { ["sub/" + SEALED_MARKER]: "fine\n" }), true);
    expect(nested.files.length).toBe(1);
  });

  test("a manifest that names the marker is tamper, and a sealed get of it leaves nothing in /dev/shm", async () => {
    const body = new TextEncoder().encode("planted\n");
    const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    const enc = () => {
      const e = new Encrypter();
      e.addRecipient(recipients.sealed[0]!);
      return e;
    };
    stub.blobs.set(objectKey(sha, true), await enc().encrypt(body));
    const manifest = { schema: MANIFEST_SCHEMA, run_id: "marker-forged", loop: "l", sealed: true, created_at: new Date(0).toISOString(), files: [{ path: SEALED_MARKER, sha256: sha, bytes: body.length, object: objectKey(sha, true) }] };
    const mbody = new TextEncoder().encode(JSON.stringify(manifest));
    const msha = new Bun.CryptoHasher("sha256").update(mbody).digest("hex");
    stub.blobs.set(objectKey(msha, true), await enc().encrypt(mbody));
    const pointer: Pointer = { schema: POINTER_SCHEMA, run_id: "marker-forged", loop: "l", sealed: true, manifest_sha256: msha, manifest_object: objectKey(msha, true), files: [{ sha256: sha }] };
    const dir = shmDir();
    const custody = join(work, "CUSTODY-marker.md");
    expect(await code(archiveGet({ pointer, dir, store: store(), identities: [sealedId], custody, use: () => 0 }))).toBe("E_ARCHIVE_TAMPER");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(custody, "utf8")).toContain("outcome=failed removed=yes");
  });
});

test("put refuses to write a manifest larger than get will read, and uploads no manifest", async () => {
  const deep = Array.from({ length: 15 }, (_, i) => String(i).padStart(3, "0") + "d".repeat(246)).join("/");
  const dir = join(work, "manifest-cap");
  mkdirSync(join(dir, deep), { recursive: true });
  const name = (i: number) => String(i).padStart(6, "0") + "f".repeat(110);
  const entry = deep.length + name(0).length + 260;
  const count = Math.ceil(MAX_MANIFEST_BYTES / entry) + 200;
  for (let i = 0; i < count; i++) writeFileSync(join(dir, deep, name(i)), "");
  const before = stub.requests.length;
  const err = await errorOf(put(dir, false));
  expect(err.code).toBe("E_USAGE");
  expect(err.message).toContain("no manifest was written");
  const empty = objectKey(new Bun.CryptoHasher("sha256").update("").digest("hex"), false);
  const keys = new Set(stub.requests.slice(before).map((q) => decodeURIComponent(q.path).slice(BUCKET.length + 2)));
  expect([...keys]).toEqual([empty]);
  rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe("put writes its --out pointer atomically", () => {
  test("a symlink at --out is replaced, never followed, and no temporary file stays", async () => {
    const dir = makeRun("out-link", { "a.txt": "alpha\n" });
    const outDir = join(work, "out-link-dir");
    mkdirSync(outDir);
    const victim = join(work, "out-link-victim.txt");
    writeFileSync(victim, "keep me\n");
    const pointerFile = join(outDir, "pointer.json");
    symlinkSync(victim, pointerFile);
    const got = await run(["put", dir, "--run", "out-link", "--loop", "review", "--sealed", "--recipients", cliRecipients("recipients-out.txt"), "--out", pointerFile]);
    expect(got.code).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
    expect(lstatSync(pointerFile).isFile()).toBe(true);
    expect(statSync(pointerFile).mode & 0o077).toBe(0);
    expect(parsePointer(readFileSync(pointerFile, "utf8")).sealed).toBe(true);
    expect(readdirSync(outDir)).toEqual(["pointer.json"]);
  });

  test("a long --out file name that fits the filesystem still works", async () => {
    const dir = makeRun("out-long", { "a.txt": "alpha\n" });
    const pointerFile = join(work, "p".repeat(240) + ".json");
    const got = await run(["put", dir, "--run", "out-long", "--loop", "review", "--recipients", cliRecipients("recipients-out-long.txt"), "--out", pointerFile]);
    expect(got.code).toBe(0);
    expect(parsePointer(readFileSync(pointerFile, "utf8")).run_id).toBe("out-long");
  });

  test("a pointer that cannot be written says the run is archived, names the manifest and leaves no temporary file", async () => {
    const dir = makeRun("out-fail", { "a.txt": "alpha\n" });
    const outDir = join(work, "out-fail-dir");
    mkdirSync(outDir);
    mkdirSync(join(outDir, "pointer.json"));
    writeFileSync(join(outDir, "pointer.json", "occupied"), "x\n");
    const got = await run(["put", dir, "--run", "out-fail", "--loop", "review", "--recipients", cliRecipients("recipients-out-fail.txt"), "--out", join(outDir, "pointer.json")]);
    expect(got.code).toBe(2);
    expect(got.err).toStartWith("E_USAGE archive put: the run is archived as manifest ");
    expect(readdirSync(outDir)).toEqual(["pointer.json"]);
  });
});

describe("leftovers trusts only markers get wrote", () => {
  test("symlinked, directory, malformed and cut-short markers are not leftovers, nor is a tombstone a live get owns; a dead tombstone is", async () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-strict-"));
    try {
      const dead = await deadMarker();
      const elsewhere = join(work, "elsewhere-marker");
      writeFileSync(elsewhere, dead);
      mkdirSync(join(root, "linked"));
      symlinkSync(elsewhere, join(root, "linked", SEALED_MARKER));
      mkdirSync(join(root, "dir-marker"));
      mkdirSync(join(root, "dir-marker", SEALED_MARKER));
      mkdirSync(join(root, "malformed"));
      writeFileSync(join(root, "malformed", SEALED_MARKER), "x\n");
      mkdirSync(join(root, "cut-short"));
      writeFileSync(join(root, "cut-short", SEALED_MARKER), dead.slice(0, 70));
      mkdirSync(join(root, LEFTOVER_TOMBSTONE + "crashed"));
      writeFileSync(join(root, LEFTOVER_TOMBSTONE + "crashed", "plain.txt"), "secret\n");
      const stat = readFileSync("/proc/self/stat", "utf8");
      mkdirSync(join(root, LEFTOVER_TOMBSTONE + "live"));
      writeFileSync(join(root, LEFTOVER_TOMBSTONE + "live", SEALED_MARKER), "ab".repeat(32) + "\npid=" + process.pid + "\nstart=" + stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] + "\n");
      expect(sealedLeftovers(root)).toEqual([join(root, LEFTOVER_TOMBSTONE + "crashed")]);
      const custody = join(work, "CUSTODY-strict.md");
      expect(removeLeftovers(custody, root)).toEqual([join(root, LEFTOVER_TOMBSTONE + "crashed")]);
      expect(readdirSync(root).sort()).toEqual([LEFTOVER_TOMBSTONE + "live", "cut-short", "dir-marker", "linked", "malformed"].sort());
      expect(readFileSync(custody, "utf8")).toContain("archive incident leftover " + join(root, LEFTOVER_TOMBSTONE + "crashed") + " removed=yes");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a sealed or open get refuses a directory named like a tombstone", async () => {
    const pointer = await put(makeRun("tomb-name", { "a.txt": "alpha\n" }), true);
    const dir = join("/dev/shm", LEFTOVER_TOMBSTONE + crypto.randomUUID());
    expect(await code(archiveGet({ pointer, dir, store: store(), identities: [sealedId], custody: join(work, "CUSTODY-tomb.md"), use: () => 0 }))).toBe("E_ARCHIVE_CUSTODY");
    expect(existsSync(dir)).toBe(false);
    const open = await put(makeRun("tomb-name-open", { "a.txt": "alpha\n" }), false);
    expect(await code(archiveGet({ pointer: open, dir, store: store(), identities: [openId] }))).toBe("E_ARCHIVE_CUSTODY");
    expect(existsSync(dir)).toBe(false);
  });

  test("a FIFO marker neither hangs the scan nor counts as a leftover", () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-fifo-"));
    try {
      mkdirSync(join(root, "fifo"));
      expect(Bun.spawnSync(["mkfifo", join(root, "fifo", SEALED_MARKER)]).exitCode).toBe(0);
      expect(sealedLeftovers(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)("a marker this user may not read (another user's 0600 marker or 0700 directory) is an unverifiable leftover, never clean, and --remove leaves it in place", () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-unreadable-"));
    const custody = join(work, "CUSTODY-unreadable.md");
    try {
      mkdirSync(join(root, "closed-dir"));
      writeFileSync(join(root, "closed-dir", SEALED_MARKER), "ab".repeat(32) + "\npid=" + process.pid + "\nstart=\n");
      writeFileSync(join(root, "closed-dir", "plain.txt"), "secret\n");
      mkdirSync(join(root, "closed-marker"));
      writeFileSync(join(root, "closed-marker", SEALED_MARKER), "ab".repeat(32) + "\npid=" + process.pid + "\nstart=\n");
      chmodSync(join(root, "closed-marker", SEALED_MARKER), 0o000);
      chmodSync(join(root, "closed-dir"), 0o600);
      const why = (code: string) => " (unverifiable: its marker cannot be read, " + code + "; run leftovers as root or as the user that ran get)";
      expect(sealedLeftovers(root)).toEqual([join(root, "closed-dir") + why("EACCES"), join(root, "closed-marker") + why("EACCES")]);
      expect(() => removeLeftovers(custody, root)).toThrow("removed 0, could not remove 2");
      expect(readdirSync(root).sort()).toEqual(["closed-dir", "closed-marker"]);
      expect(readFileSync(custody, "utf8")).toContain("archive incident leftover " + join(root, "closed-dir") + " removed=NO");
    } finally {
      chmodSync(join(root, "closed-dir"), 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a leftover that cannot be removed is logged and reported after the others are removed", async () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-fail-"));
    const custody = join(work, "CUSTODY-fail.md");
    try {
      for (const name of ["a-stuck", "b-ok"]) {
        mkdirSync(join(root, name, "sub"), { recursive: true });
        writeFileSync(join(root, name, SEALED_MARKER), await deadMarker());
        writeFileSync(join(root, name, "sub", "plain.txt"), "secret\n");
      }
      chmodSync(join(root, "a-stuck", "sub"), 0o500);
      const err = (() => {
        try {
          removeLeftovers(custody, root);
        } catch (e) {
          return e as ArchiveError;
        }
      })();
      expect(err?.code).toBe("E_ARCHIVE_CUSTODY");
      expect(err?.message).toContain("(was " + join(root, "a-stuck") + ")");
      expect(existsSync(join(root, "b-ok"))).toBe(false);
      const log = readFileSync(custody, "utf8");
      expect(log).toContain("archive incident leftover " + join(root, "a-stuck") + " removed=NO");
      expect(log).toContain("archive incident leftover " + join(root, "b-ok") + " removed=yes");
    } finally {
      for (const name of readdirSync(root)) if (existsSync(join(root, name, "sub"))) chmodSync(join(root, name, "sub"), 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a leftover that cannot be moved to its tombstone is logged and reported, not skipped", async () => {
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-stuck-"));
    const custody = join(work, "CUSTODY-stuck.md");
    try {
      mkdirSync(join(root, "left"));
      writeFileSync(join(root, "left", SEALED_MARKER), await deadMarker());
      chmodSync(root, 0o500);
      expect(() => removeLeftovers(custody, root)).toThrow("cannot move it");
      expect(existsSync(join(root, "left"))).toBe(true);
      expect(readFileSync(custody, "utf8")).toContain("archive incident leftover " + join(root, "left") + " removed=NO");
    } finally {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a real sealed get's marker is in the form leftovers accepts once its owner is gone", async () => {
    const pointer = await put(makeRun("marker-form", { "a.txt": "alpha\n" }), true);
    let marker = "";
    await archiveGet({ pointer, dir: shmDir(), store: store(), identities: [sealedId], custody: join(work, "CUSTODY-form.md"), use: (root) => (marker = readFileSync(join(root, SEALED_MARKER), "utf8")) });
    const root = mkdtempSync(join("/dev/shm", "archive-leftover-form-"));
    try {
      mkdirSync(join(root, "crashed"));
      writeFileSync(join(root, "crashed", SEALED_MARKER), marker.replace(/^start=\d*$/m, "start=1"));
      expect(sealedLeftovers(root)).toEqual([join(root, "crashed")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("get's command runs in its own process group", () => {
  test("a background process the command leaves behind is killed when the command exits", async () => {
    const dir = makeRun("pgroup-exit", { "a.txt": "alpha\n" });
    const pointerFile = join(work, "pgroup-exit-pointer.json");
    expect((await run(["put", dir, "--run", "pgroup-exit", "--loop", "review", "--recipients", cliRecipients("recipients-pg.txt"), "--out", pointerFile])).code).toBe(0);
    const pidFile = join(work, "pgroup-exit.pid");
    const got = await run(["get", pointerFile, join(work, "pgroup-exit-out"), "--", "sh", "-c", "sleep 60 & echo $! > " + pidFile], { EVAL_ARCHIVE_AGE_IDENTITY: openId });
    expect(got.code).toBe(0);
    expect(await exits(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  }, 30_000);

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(signal + " during a sealed get kills the command's background processes too", async () => {
      const dir = makeRun("pgroup-term-" + signal, { "held.txt": "held\n" });
      const pointerFile = join(work, "pgroup-term-" + signal + "-pointer.json");
      expect((await run(["put", dir, "--run", "pgroup-term", "--loop", "review", "--sealed", "--recipients", cliRecipients("recipients-pg-term.txt"), "--out", pointerFile])).code).toBe(0);
      const target = shmDir();
      const pidFile = join(work, "pgroup-term-" + signal + ".pid");
      const proc = Bun.spawn(["bun", join(REPO, "src/archive/cli.ts"), "get", pointerFile, target, "--custody", join(work, "CUSTODY-pg.md"), "--", "sh", "-c", "sleep 60 & echo $! > " + pidFile + "; wait"], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env, EVAL_ARCHIVE_AGE_IDENTITY: sealedId }, cwd: work, stdout: "pipe", stderr: "pipe" });
      const started = Date.now();
      while (!existsSync(pidFile) && Date.now() - started < 10_000) await Bun.sleep(50);
      proc.kill(signal);
      expect(await proc.exited).toBe(130);
      expect(existsSync(target)).toBe(false);
      expect(await exits(Number(readFileSync(pidFile, "utf8")))).toBe(true);
    }, 30_000);
  }
});

describe("archive reason codes are registered", () => {
  test("every code the archive prints is in src/errors/codes.ts, with the archive's fix line and the CLI's exit 2", () => {
    const source = ["src/archive/archive.ts", "src/archive/cli.ts"].map((f) => readFileSync(join(REPO, f), "utf8")).join("\n");
    const printed = new Set(source.match(/\bE_[A-Z_]+\b/g));
    for (const c of printed) expect([c, isReasonCode(c)]).toEqual([c, true]);
    for (const [c, fix] of Object.entries(ARCHIVE_FIX)) {
      expect(isReasonCode(c)).toBe(true);
      if (c.startsWith("E_ARCHIVE_")) {
        const info = CODES[c as keyof typeof CODES];
        expect(info.fix).toBe(fix);
        expect(info.exit).toBe(2);
        expect(info.owner).toBe("U20");
      }
    }
  });
});

test("put works with the committed recipients file and encrypts to both recipients of the set", async () => {
  const committed = loadRecipients();
  for (const sealed of [false, true]) {
    const pointer = await archivePut({ dir: makeRun("committed-" + sealed, { "a.txt": "committed " + sealed + "\n" }), runId: "committed", loop: "l", sealed, store: store(), recipients: committed, env });
    const header = new TextDecoder().decode(stub.blobs.get(objectKey(pointer.files[0]!.sha256, sealed))!.subarray(0, 600));
    expect(header.split("\n").filter((l) => l.startsWith("-> X25519 ")).length).toBe(2);
  }
});
