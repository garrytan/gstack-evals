import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeDriver } from "../../src/adapters/claude-code/driver.ts";
import { codexDriver } from "../../src/adapters/codex/driver.ts";
import {
  archiveGet,
  archivePut,
  archiveVerify,
  ArchiveError,
  loadManifest,
  openStore,
  parsePointer,
  type Pointer,
  type Recipients,
} from "../../src/archive/archive.ts";
import { generateX25519Identity, identityToRecipient } from "../../src/archive/vendor/typage/index.ts";
import {
  ArtifactError,
  assertNativeZstd,
  boundBlob,
  BoundedJsonlWriter,
  boundJsonValue,
  compressJsonlFile,
  compressTrialArtifacts,
  DEFAULT_MAX_TOOL_OUTPUT_BYTES,
  DEFAULT_ZSTD_LEVEL,
  isZstdBytes,
  packTarZstd,
  readArtifactBytes,
  readArtifactJsonl,
  readArtifactText,
  resolveArtifactBounds,
  aggregateTrialArtifacts,
  sanitizeArtifactReceiptForCustody,
  toTrialArtifacts,
  sliceUtf8Bytes,
  unpackTarZstd,
  ZSTD_MAGIC,
  zstdCompress,
  zstdDecompress,
  type ArtifactReceipt,
} from "../../src/trial/artifacts.ts";
import { copyToSink, expandCompressedSiblings } from "../../src/trial/durable.ts";
import type { AgentSession, Sandbox, StepResult } from "../../src/trial/sandbox.ts";
import { runTrial } from "../../src/trial/trial.ts";
import { startS3Stub, type S3Stub } from "../archive/s3-stub.ts";

const roots: string[] = [];
const scratch = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), "gse-artifacts-" + name + "-"));
  roots.push(dir);
  return dir;
};

let stub: S3Stub;
let s3Env: Record<string, string>;
let sealedId: string;
let openId: string;
let recipients: Recipients;

beforeAll(async () => {
  stub = startS3Stub("AKIATESTART0001", "artifacts-test-bucket");
  s3Env = {
    EVAL_ARCHIVE_S3_ENDPOINT: stub.url,
    EVAL_ARCHIVE_S3_BUCKET: "artifacts-test-bucket",
    EVAL_ARCHIVE_S3_REGION: "auto",
    EVAL_ARCHIVE_S3_ACCESS_KEY_ID: "AKIATESTART0001",
    EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY: ["stub", "secret", "artifacts", "88a1c"].join("-"),
  };
  sealedId = await generateX25519Identity();
  openId = await generateX25519Identity();
  recipients = {
    sealed: [await identityToRecipient(sealedId)],
    open: [await identityToRecipient(openId)],
  };
});

afterAll(() => {
  stub.stop();
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

describe("native Bun zstd compression, decompression bounds and corrupt fail-closed behavior", () => {
  test("compresses with zstd magic bytes at level 3 and fails explicitly when native zstd is unavailable", () => {
    expect(DEFAULT_ZSTD_LEVEL).toBe(3);
    const payload = "hello zstd artifact line\n".repeat(500);
    const compressed = zstdCompress(payload);
    expect(isZstdBytes(compressed)).toBe(true);
    expect(Array.from(compressed.subarray(0, 4))).toEqual(Array.from(ZSTD_MAGIC));
    expect(compressed.byteLength).toBeLessThan(payload.length / 5);
    expect(Buffer.from(zstdDecompress(compressed)).toString("utf8")).toBe(payload);

    // Empty payload round-trips cleanly
    const emptyZst = zstdCompress(new Uint8Array(0));
    expect(isZstdBytes(emptyZst)).toBe(true);
    expect(zstdDecompress(emptyZst).byteLength).toBe(0);

    // Explicit failure when native zstd is absent
    expect(() => assertNativeZstd({})).toThrow(ArtifactError);
    try {
      zstdCompress("hi", 3, {});
      expect.unreachable("should have thrown ZSTD_UNAVAILABLE");
    } catch (e) {
      expect(e).toBeInstanceOf(ArtifactError);
      expect((e as ArtifactError).code).toBe("ZSTD_UNAVAILABLE");
    }
  });

  test("rejects decompression bombs, forged frame headers, truncated frames and trailing garbage", () => {
    // 1. Decompression bomb (20 MiB zeros compressed to < 1 KiB)
    const bomb = zstdCompress("a".repeat(20 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(2048);
    expect(() => zstdDecompress(bomb, { maxOutputLength: 1024 * 1024 })).toThrow(ArtifactError);
    try {
      zstdDecompress(bomb, { maxOutputLength: 1024 * 1024 });
    } catch (e) {
      expect((e as ArtifactError).code).toBe("ZSTD_TOO_LARGE");
    }

    // 2. Forged 64 MiB RFC 8878 Frame_Content_Size header
    const forged = new Uint8Array(13);
    forged.set([0x28, 0xb5, 0x2f, 0xfd, 0xe0], 0);
    new DataView(forged.buffer).setBigUint64(5, 64n * 1024n * 1024n, true);
    try {
      zstdDecompress(forged, { maxOutputLength: 1024 });
      expect.unreachable("forged header should fail");
    } catch (e) {
      expect((e as ArtifactError).code).toBe("ZSTD_TOO_LARGE");
    }

    // 3. Concatenated small frame + bomb frame
    const concatBomb = Buffer.concat([zstdCompress("ok"), bomb]);
    try {
      zstdDecompress(new Uint8Array(concatBomb), { maxOutputLength: 1024 });
      expect.unreachable("concat bomb should fail");
    } catch (e) {
      expect((e as ArtifactError).code).toBe("ZSTD_TOO_LARGE");
    }

    // 4. Truncated frames, magic-only, flipped bytes, trailing garbage
    const valid = zstdCompress("line one\nline two\n".repeat(40));
    const flipped = new Uint8Array(valid);
    flipped[flipped.length - 2]! ^= 0xff;
    const corruptCases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]),
      new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0]),
      valid.subarray(0, valid.length - 5),
      flipped,
      new Uint8Array(Buffer.concat([valid, Buffer.from("trailing-garbage")])),
      new Uint8Array(Buffer.from("plain text not zstd")),
    ];
    for (const c of corruptCases) {
      try {
        zstdDecompress(c, { maxOutputLength: 1024 * 1024 });
        expect.unreachable("corrupt frame must throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ArtifactError);
        expect((e as ArtifactError).code).toBe("ZSTD_CORRUPT");
      }
    }
  });

  test("transparent reader handles legacy plaintext, .zst siblings, magic-detected files, and fails closed on corrupt .zst without falling back to stale plaintext", () => {
    const dir = scratch("reader");
    const legacy = join(dir, "legacy.jsonl");
    writeFileSync(legacy, '{"turn":1}\n{"turn":2}\n');
    expect(readArtifactJsonl(legacy)).toEqual([{ turn: 1 }, { turn: 2 }]);

    // Compressed sibling read via either .zst or base path
    const freshText = '{"turn":1,"fresh":true}\n';
    const staleText = '{"turn":1,"stale":true}\n';
    const base = join(dir, "transcript.ndjson");
    const sibling = join(dir, "transcript.jsonl.zst");
    writeFileSync(base, staleText);
    writeFileSync(sibling, zstdCompress(freshText));
    expect(readArtifactJsonl(sibling)).toEqual([{ turn: 1, fresh: true }]);
    expect(readArtifactJsonl(base)).toEqual([{ turn: 1, fresh: true }]);

    // Corrupt sibling .zst MUST fail closed and NEVER silently fall back to stale plaintext
    writeFileSync(sibling, new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0]));
    expect(() => readArtifactText(sibling)).toThrow(ArtifactError);
    expect(() => readArtifactText(base)).toThrow(ArtifactError);

    // Plaintext masquerading as .zst MUST fail closed
    const fakeZst = join(dir, "fake.jsonl.zst");
    writeFileSync(fakeZst, '{"not":"compressed"}\n');
    expect(() => readArtifactText(fakeZst)).toThrow(ArtifactError);

    // Zstd magic bytes in a file without .zst extension are transparently decompressed
    const magicNoExt = join(dir, "magic-stream.jsonl");
    writeFileSync(magicNoExt, zstdCompress('{"magic":true}\n'));
    expect(readArtifactJsonl(magicNoExt)).toEqual([{ magic: true }]);

    // Tiny valid incompressible .zst frame succeeds when maxOutputLength equals uncompressed length
    const tinyRaw = Buffer.from(Array.from({ length: 100 }, (_, i) => (i * 37) & 0xff));
    const tinyZst = join(dir, "tiny.bin.zst");
    writeFileSync(tinyZst, zstdCompress(tinyRaw));
    expect(Buffer.from(readArtifactBytes(tinyZst, { maxOutputLength: 100 })).equals(tinyRaw)).toBe(true);
  });
});

describe("deterministic per-blob truncation, UTF-8 boundaries and bounded JSONL spill ceiling", () => {
  test("hashes full original blob before deterministic truncation at 256 KiB and never mutates live objects", () => {
    expect(DEFAULT_MAX_TOOL_OUTPUT_BYTES).toBe(256 * 1024);
    const exactLimit = "x".repeat(DEFAULT_MAX_TOOL_OUTPUT_BYTES);
    expect(boundBlob(exactLimit)).toBe(exactLimit);

    const big = "A".repeat(DEFAULT_MAX_TOOL_OUTPUT_BYTES + 1024);
    const expectedSha = createHash("sha256").update(big, "utf8").digest("hex");
    const marker = boundBlob(big);
    expect(marker).toEqual({
      truncated: true,
      original_bytes: DEFAULT_MAX_TOOL_OUTPUT_BYTES + 1024,
      sha256: expectedSha,
    });

    // UTF-8 boundary slicing never splits multi-byte codepoints (emojis = 4 bytes, CJK = 3 bytes)
    const multi = "🚀🔥漢字é"; // 4 + 4 + 3 + 3 + 2 = 16 bytes
    const rawMulti = Buffer.from(multi, "utf8");
    for (let cap = 0; cap <= rawMulti.byteLength; cap++) {
      const sliced = sliceUtf8Bytes(rawMulti, cap);
      expect(Buffer.byteLength(sliced, "utf8")).toBeLessThanOrEqual(cap);
      expect(sliced.includes("\uFFFD")).toBe(false);
    }
    expect(sliceUtf8Bytes(rawMulti, 5)).toBe("🚀");
    expect(sliceUtf8Bytes(rawMulti, 8)).toBe("🚀🔥");
    expect(sliceUtf8Bytes(rawMulti, 10)).toBe("🚀🔥");
    expect(sliceUtf8Bytes(rawMulti, 11)).toBe("🚀🔥漢");

    // Live tool output object is NEVER mutated by boundJsonValue
    const liveEvent = { type: "tool_result", content: "Z".repeat(5000), nested: { out: "Y".repeat(5000) } };
    const { value, truncatedBlobs } = boundJsonValue(liveEvent, 1024);
    expect(truncatedBlobs).toBe(2);
    expect(liveEvent.content.length).toBe(5000);
    expect(liveEvent.nested.out.length).toBe(5000);
    expect((value as { content: { truncated: boolean; original_bytes: number; sha256: string } }).content).toEqual({
      truncated: true,
      original_bytes: 5000,
      sha256: createHash("sha256").update("Z".repeat(5000)).digest("hex"),
    });

    // Env configuration for bounds
    const envBounds = resolveArtifactBounds({}, { GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES: "4096", GSTACK_EVALS_ARTIFACT_MAX_BYTES: "65536" });
    expect(envBounds.maxToolOutputBytes).toBe(4096);
    expect(envBounds.artifactMaxBytes).toBe(65536);
  });

  test("BoundedJsonlWriter never tears JSONL lines and enforces per-trial spill ceiling", () => {
    const dir = scratch("spill");
    const file = join(dir, "trace.jsonl");
    const writer = new BoundedJsonlWriter(file, { maxToolOutputBytes: 200, artifactMaxBytes: 1200 });
    for (let i = 1; i <= 25; i++) {
      writer.write({ turn: i, output: "X".repeat(500) });
    }
    const stats = writer.close();
    expect(stats.spillTruncated).toBe(true);
    expect(stats.droppedLines).toBeGreaterThan(0);
    expect(stats.truncatedBlobs).toBeGreaterThan(0);
    // Every single line parses cleanly as valid JSON (zero torn lines!)
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.at(-1)?.type).toBe("artifact_spill_truncated");
    expect(parsed.at(-1)?.truncated).toBe(true);
  });
});

describe("trial-close compression, .tar.zst, durable sink and archive sealed privacy", () => {
  test("packTarZstd and unpackTarZstd round-trip deterministically and reject unsafe paths", () => {
    const entries = [
      { path: "sessions/2026/12/08/rollout-b.jsonl", content: Buffer.from('{"b":2}\n') },
      { path: "sessions/2026/12/08/rollout-a.jsonl", content: Buffer.from('{"a":1}\n') },
    ];
    const p1 = packTarZstd(entries);
    const p2 = packTarZstd([...entries].reverse());
    expect(p1.sha256).toBe(p2.sha256);
    expect(Buffer.from(p1.compressed).equals(Buffer.from(p2.compressed))).toBe(true);
    const unpacked = unpackTarZstd(p1.compressed);
    expect([...unpacked.keys()]).toEqual(["sessions/2026/12/08/rollout-a.jsonl", "sessions/2026/12/08/rollout-b.jsonl"]);
    expect(Buffer.from(unpacked.get("sessions/2026/12/08/rollout-a.jsonl")!).toString("utf8")).toBe('{"a":1}\n');
    expect(() => packTarZstd([{ path: "../escape.txt", content: Buffer.from("x") }])).toThrow(ArtifactError);
  });

  test("compressTrialArtifacts compresses heavy transcripts/rollouts into sibling .zst/.tar.zst, keeps live transcript.ndjson intact and proxy journal untouched", () => {
    const dir = scratch("trial-compress");
    const hostDir = join(dir, "host");
    const rolloutDir = join(hostDir, "codex-sessions", "sessions", "2026", "12", "08");
    const proxyDir = join(dir, "proxy");
    mkdirSync(rolloutDir, { recursive: true });
    mkdirSync(proxyDir, { recursive: true });

    const bigOutput = "TOOL_LOG_LINE_0123456789\n".repeat(20_000); // ~500 KiB per blob
    const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ type: "user", turn: i + 1, tool_output: bigOutput })).join("\n") + "\n";
    const liveTranscript = join(hostDir, "transcript.ndjson");
    writeFileSync(liveTranscript, lines);
    writeFileSync(join(rolloutDir, "rollout-001.jsonl"), JSON.stringify({ type: "response_item", output: bigOutput }) + "\n");
    const proxyJournal = join(proxyDir, "journal.ndjson");
    const proxyBody = '{"kind":"reserve","id":"r1"}\n';
    writeFileSync(proxyJournal, proxyBody);

    const result = compressTrialArtifacts({ trialDir: dir, hostDir, config: { maxToolOutputBytes: 256 * 1024, artifactMaxBytes: 8 * 1024 * 1024 } });
    // Live transcript.ndjson stays untouched and unclipped
    expect(readFileSync(liveTranscript, "utf8")).toBe(lines);
    // Proxy recovery journal stays completely untouched (no .zst, no edits)
    expect(readFileSync(proxyJournal, "utf8")).toBe(proxyBody);
    expect(existsSync(join(proxyDir, "journal.jsonl.zst"))).toBe(false);
    // Sibling .jsonl.zst and .tar.zst created and tightly bounded (< 1 MB)
    expect(existsSync(join(hostDir, "transcript.jsonl.zst"))).toBe(true);
    expect(existsSync(join(hostDir, "codex-sessions.tar.zst"))).toBe(true);
    expect(result.receipt.artifact_bytes_compressed).toBeLessThan(1024 * 1024);
    expect(result.receipt.truncated_blobs).toBe(21);
    expect(result.receipt.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Transparent reader decodes bounded JSONL lines without torn lines
    const decoded = readArtifactJsonl<{ tool_output: { truncated: boolean; original_bytes: number; sha256: string } }>(join(hostDir, "transcript.jsonl.zst"));
    expect(decoded).toHaveLength(20);
    expect(decoded[0]!.tool_output).toEqual({
      truncated: true,
      original_bytes: Buffer.byteLength(bigOutput, "utf8"),
      sha256: createHash("sha256").update(bigOutput, "utf8").digest("hex"),
    });

    // Custody receipt projection has ONLY the 3 allowed fields
    const custody = sanitizeArtifactReceiptForCustody(result.receipt);
    expect(Object.keys(custody).sort()).toEqual(["artifact_bytes_compressed", "artifact_bytes_raw", "artifact_sha256"]);

    // Durable sink copies compressed siblings cleanly
    const sink = scratch("durable-sink");
    const expanded = expandCompressedSiblings([liveTranscript, join(hostDir, "codex-sessions")]);
    expect(expanded).toContain(join(hostDir, "transcript.jsonl.zst"));
    expect(expanded).toContain(join(hostDir, "codex-sessions.tar.zst"));
    const copied = copyToSink(dir, [liveTranscript, join(hostDir, "codex-sessions")], sink, { includeCompressedSiblings: true });
    expect(copied.some((p) => p.endsWith("transcript.jsonl.zst"))).toBe(true);
    expect(copied.some((p) => p.endsWith("codex-sessions.tar.zst"))).toBe(true);
  });

  test("claudeCodeDriver and runTrial record bounded tool-trace.jsonl.zst and receipt without clipping verdict turns or live tool output", async () => {
    const dir = scratch("driver-artifacts");
    const tasksDir = scratch("driver-artifacts-tasks");
    const bigToolResult = "SENSITIVE_OUTPUT_".repeat(25_000); // > 256 KiB
    const liveSeenByDriver: string[] = [];

    const driver = claudeCodeDriver({
      model: "claude-opus-5-5",
      provider: "anthropic",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s1", token: "gse_" + "c".repeat(43) },
      skill: null,
      out: join(dir, "host"),
      artifacts: { maxToolOutputBytes: 4096, artifactMaxBytes: 1024 * 1024 },
      query: async function* ({ prompt }) {
        for await (const _m of prompt) {
          yield { type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.314", tools: ["Bash"], skills: [] };
          yield { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "echo big" } }] }, parent_tool_use_id: null };
          const tr = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: bigToolResult }] }, parent_tool_use_id: null };
          yield tr;
          liveSeenByDriver.push(String(tr.message.content[0]!.content));
          yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "FINAL_VERDICT_ANSWER" }] }, parent_tool_use_id: null };
          yield { type: "result", subtype: "success", num_turns: 1 };
          break;
        }
      },
    });

    const fakeSandbox: Sandbox = {
      isolation: "docker",
      workPath: (_w, id) => "/work/" + id,
      fixturesPath: () => "/fixtures",
      homePath: () => "/home/agent",
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: () => ({
        exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        spawn: () => {
          throw new Error("unused");
        },
        stop: () => {},
      }),
    };

    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "before", round: 1, trial: 0 },
      task: { id: "t1", prompt: "run command" },
      tasksDir,
      sandbox: fakeSandbox,
      dir,
      timeoutS: 60,
      agent: driver,
    });

    // Live tool output and verdict turns are NEVER clipped
    expect(liveSeenByDriver[0]!.length).toBe(bigToolResult.length);
    expect(run.record.turns).toEqual(["FINAL_VERDICT_ANSWER"]);
    expect(existsSync(join(dir, "host", "transcript.ndjson"))).toBe(true);
    expect(existsSync(join(dir, "host", "transcript.jsonl.zst"))).toBe(true);
    expect(existsSync(join(dir, "host", "tool-trace.jsonl.zst"))).toBe(true);
    expect(run.artifacts?.artifact_bytes_compressed).toBeGreaterThan(0);
    expect(run.artifacts?.artifact_bytes_raw).toBeGreaterThan(0);
    expect((run.artifacts as ArtifactReceipt | undefined)?.truncated_blobs).toBeGreaterThanOrEqual(2);
    expect(run.record.artifacts).toEqual(toTrialArtifacts(run.artifacts!));
    const trace = readArtifactJsonl<{ kind: string; content?: { truncated: boolean; original_bytes: number; sha256: string } }>(join(dir, "host", "tool-trace.jsonl.zst"));
    const trRow = trace.find((r) => r.kind === "tool_result")!;
    expect(trRow.content).toEqual({
      truncated: true,
      original_bytes: Buffer.byteLength(bigToolResult, "utf8"),
      sha256: createHash("sha256").update(bigToolResult, "utf8").digest("hex"),
    });
    const trialJson = JSON.parse(readFileSync(join(dir, "trial.json"), "utf8")) as { artifacts?: { artifact_sha256: string } };
    expect(trialJson.artifacts?.artifact_sha256).toBe(run.artifacts?.artifact_sha256);
  });

  test("archivePut keeps sealed pointers digest-only, computes artifact-only manifest counts, skips unrelated .zst, and fails closed on corrupt trial .zst", async () => {
    const dir = scratch("archive-zst");
    const hostDir = join(dir, "secret-task-123", "host");
    mkdirSync(hostDir, { recursive: true });
    const raw = '{"secret_task":"held-out-body"}\n'.repeat(200);
    const srcJsonl = join(hostDir, "transcript.ndjson");
    const destZst = join(hostDir, "transcript.jsonl.zst");
    writeFileSync(srcJsonl, raw);
    compressJsonlFile(srcJsonl, destZst);
    rmSync(srcJsonl);
    // Plain metadata file and unrelated non-trial .zst must NOT break upload or pollute artifact_bytes_raw!
    writeFileSync(join(dir, "notes.txt"), "plain-metadata-bytes".repeat(50));
    writeFileSync(join(dir, "unrelated-data.tar.zst"), Buffer.from("opaque-non-zstd-payload"));

    const expectedArtifacts = {
      artifact_bytes_raw: Buffer.byteLength(raw, "utf8"),
      artifact_bytes_compressed: readFileSync(destZst).byteLength,
      artifact_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    };

    const store = openStore(s3Env);
    const pointer = await archivePut({ dir, runId: "run-zst-sealed", loop: "pr0b", sealed: true, store, recipients, env: s3Env });
    // The sealed pointer exposes only digests, not filenames or artifact byte counts.
    expect(pointer.sealed).toBe(true);
    expect(pointer.files).toHaveLength(3);
    expect(pointer.files.every((f) => Object.keys(f).join(",") === "sha256")).toBe(true);
    expect(pointer.artifacts).toBeUndefined();
    expect(JSON.stringify(pointer)).not.toContain("secret-task-123");
    // parsePointer accepts legacy sealed pointers carrying valid artifacts by stripping the summary on input, while rejecting invalid artifacts shapes
    const legacyParsed = parsePointer(JSON.stringify({ ...pointer, artifacts: { artifact_bytes_raw: expectedArtifacts.artifact_bytes_raw, artifact_bytes_compressed: expectedArtifacts.artifact_bytes_compressed, artifact_sha256: "a".repeat(64) } }));
    expect(legacyParsed.artifacts).toBeUndefined();
    expect(() => parsePointer(JSON.stringify({ ...pointer, artifacts: { artifact_bytes_raw: -1, artifact_bytes_compressed: 1, artifact_sha256: "bad" } }))).toThrow(ArchiveError);
    // Encrypted manifest carries exact artifact-only counts (excluding notes.txt and unrelated-data.tar.zst)
    const parsed = parsePointer(JSON.stringify(pointer));
    const manifest = await loadManifest(store, parsed, [sealedId]);
    expect(manifest.artifacts).toEqual(expectedArtifacts);
    const custody = join(scratch("archive-custody"), "CUSTODY.md");
    await archiveVerify({ pointer: parsed, store, identities: [sealedId], custody });

    // Corrupt known trial .zst fails archivePut BEFORE uploading any object and leaks NO sealed directory name
    const badDir = scratch("archive-corrupt-zst");
    mkdirSync(join(badDir, "sealed-secret-name-99", "host"), { recursive: true });
    writeFileSync(join(badDir, "sealed-secret-name-99", "host", "transcript.jsonl.zst"), new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0]));
    const reqsBefore = stub.requests.length;
    try {
      await archivePut({ dir: badDir, runId: "run-bad-zst", loop: "pr0b", sealed: true, store, recipients, env: s3Env });
      expect.unreachable("corrupt trial zst must fail archivePut");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveError);
      expect((e as ArchiveError).code).toBe("E_USAGE");
      expect((e as Error).message).not.toContain("sealed-secret-name-99");
      expect(stub.requests.length).toBe(reqsBefore);
    }

    // Open archive carries artifact-only counts on both pointer and manifest, catches tampered pointer.artifacts, and restores cleanly
    const openPtr = await archivePut({ dir, runId: "run-zst-open", loop: "pr0b", sealed: false, store, recipients, env: s3Env });
    expect(openPtr.artifacts).toEqual(expectedArtifacts);
    const tamperedOpen: Pointer = { ...openPtr, artifacts: { ...openPtr.artifacts!, artifact_bytes_raw: openPtr.artifacts!.artifact_bytes_raw + 1 } };
    await expect(loadManifest(store, tamperedOpen, [openId])).rejects.toThrow(ArchiveError);
    const restoredDir = join(scratch("archive-open-out"), "restored");
    await archiveGet({ pointer: openPtr, dir: restoredDir, store, identities: [openId] });
    expect(readArtifactText(join(restoredDir, "secret-task-123", "host", "transcript.jsonl.zst"))).toBe(raw);
    expect(readArtifactText(join(restoredDir, "secret-task-123", "host", "transcript.ndjson"))).toBe(raw);
  });

  test("bounding and compressing tool traces preserves a literal __proto__ key as data", () => {
    const payload = JSON.parse('{"__proto__":{"result":"ok"}}');
    const { value } = boundJsonValue(payload, 128);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.hasOwn(value as object, "__proto__")).toBe(true);

    const dir = scratch("literal-key");
    const hostDir = join(dir, "host");
    mkdirSync(hostDir);
    writeFileSync(join(hostDir, "tool-trace.jsonl"), JSON.stringify(payload) + "\n");
    compressTrialArtifacts({ trialDir: dir, hostDir, config: { maxToolOutputBytes: 128 } });
    const [row] = readArtifactJsonl(join(hostDir, "tool-trace.jsonl.zst"));
    expect(JSON.stringify(row)).toBe(JSON.stringify(payload));
  });

  test("compressTrialArtifacts preserves pre-truncated markers and spill flags written by BoundedJsonlWriter", () => {
    const dir = scratch("prebounded");
    const hostDir = join(dir, "host");
    const writer = new BoundedJsonlWriter(join(hostDir, "tool-trace.jsonl"), { maxToolOutputBytes: 128, artifactMaxBytes: 600 });
    for (let i = 1; i <= 15; i++) writer.write({ turn: i, out: "P".repeat(400) });
    writer.close();
    const res = compressTrialArtifacts({ trialDir: dir, hostDir, config: { maxToolOutputBytes: 128, artifactMaxBytes: 64 * 1024 } });
    expect(res.receipt.truncated_blobs).toBeGreaterThan(0);
    expect(res.receipt.spill_truncated).toBe(true);
    expect(existsSync(join(hostDir, "tool-trace.jsonl.zst"))).toBe(true);
  });

  test("codexDriver compresses transcript, tool-trace and codex-sessions into sibling .jsonl.zst/.tar.zst while keeping live files intact", async () => {
    const out = scratch("cx-art");
    const home = scratch("cx-art-home");
    const rolloutDir = join(home, ".codex", "sessions", "2026", "12", "08");
    mkdirSync(rolloutDir, { recursive: true });
    const bigCmdOut = "CODEX_TOOL_OUTPUT_".repeat(500); // > 4096 bytes
    writeFileSync(join(rolloutDir, "rollout-001-t-art.jsonl"), JSON.stringify({ type: "response_item", output: bigCmdOut }) + "\n");

    const session: AgentSession = {
      exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      spawn: (argv) => {
        const { spawn } = require("node:child_process") as typeof import("node:child_process");
        if (argv[0] === "sh") {
          return spawn("sh", argv.slice(1), { env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex") }, stdio: ["pipe", "pipe", "pipe"] });
        }
        if (argv.includes("--version")) {
          return spawn("sh", ["-c", "echo codex 0.166.0"], { stdio: ["pipe", "pipe", "pipe"] });
        }
        const events = [
          JSON.stringify({ type: "thread.started", thread_id: "t-art" }),
          JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "cat big.log", aggregated_output: bigCmdOut, status: "completed", exit_code: 0 } }),
          JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "finished" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 10 } }),
        ];
        const script = "cat >/dev/null; " + events.map((l) => "printf '%s\n' '" + l + "'").join("; ");
        return spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"] });
      },
      stop: () => {},
    };

    const driver = codexDriver({
      model: "gpt-6.1-sol",
      provider: "openai",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s1", token: "gse_" + "d".repeat(43) },
      effort: "low",
      skill: null,
      out,
      artifacts: { maxToolOutputBytes: 2048, artifactMaxBytes: 1024 * 1024 },
    });

    const outcome = await driver.run(session, { id: "t-cx-art", prompt: "inspect logs" }, 30_000);
    expect(outcome.turns).toEqual(["finished"]);
    expect(existsSync(join(out, "transcript.ndjson"))).toBe(true);
    expect(existsSync(join(out, "transcript.jsonl.zst"))).toBe(true);
    expect(existsSync(join(out, "tool-trace.jsonl.zst"))).toBe(true);
    expect(existsSync(join(out, "codex-sessions.tar.zst"))).toBe(true);
    expect(outcome.artifacts?.artifact_bytes_compressed).toBeGreaterThan(0);
    expect((outcome.artifacts as ArtifactReceipt | undefined)?.truncated_blobs).toBeGreaterThanOrEqual(3);
    const unpacked = unpackTarZstd(readFileSync(join(out, "codex-sessions.tar.zst")));
    expect([...unpacked.keys()]).toEqual(["sessions/2026/12/08/rollout-001-t-art.jsonl"]);
  });
  test("toTrialArtifacts and aggregateTrialArtifacts produce schema-closed custody receipts", () => {
    const a = toTrialArtifacts({
      artifact_bytes_compressed: 120,
      artifact_bytes_raw: 1200,
      artifact_sha256: "a".repeat(64),
    });
    const b = toTrialArtifacts({
      artifact_bytes_compressed: 80,
      artifact_bytes_raw: 800,
      artifact_sha256: "b".repeat(64),
    });
    expect(Object.keys(a).sort()).toEqual(["artifact_bytes_compressed", "artifact_bytes_raw", "artifact_sha256"]);
    expect(aggregateTrialArtifacts([a])).toEqual(a);
    const aggAB = aggregateTrialArtifacts([a, b]);
    const aggBA = aggregateTrialArtifacts([b, a]);
    expect(aggAB).toEqual(aggBA);
    expect([aggAB.artifact_bytes_compressed, aggAB.artifact_bytes_raw]).toEqual([200, 2000]);
    expect(aggAB.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("Pass 1 regressions: preserves TruncatedBlobMarker sha256 under small cap, enforces strict artifactMaxBytes on tar/spill, prioritizes offering.jsonl, streams large logs, and runTrial finish survives compression errors", async () => {
    // 1. Second-pass boundJsonValue under small cap (32 bytes) preserves 64-hex sha256 verbatim!
    const origSha = createHash("sha256").update("HUGE_TOOL_OUTPUT_PAYLOAD_1234567890_ABCDEF").digest("hex");
    const firstPass = boundJsonValue({ tool_result: "HUGE_TOOL_OUTPUT_PAYLOAD_1234567890_ABCDEF" }, 32);
    const secondPass = boundJsonValue(firstPass.value, 32);
    expect(secondPass.truncatedBlobs).toBe(0);
    expect(secondPass.value).toEqual({
      tool_result: { truncated: true, original_bytes: 42, sha256: origSha },
    });

    // 2. Strict artifactMaxBytes holds across tar headers/padding/EOF, spill markers, and stderr logs, and offering.jsonl is never starved
    const tightDir = scratch("tight-budget");
    const tightHost = join(tightDir, "host");
    const rolloutDir = join(tightHost, "codex-sessions", "sessions", "2026", "12", "08");
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(tightHost, "offering.jsonl"),
      JSON.stringify({ turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["s1"], target_offered: true, latency_ms: 2, error_code: null }) + "\n",
    );
    writeFileSync(join(tightHost, "transcript.ndjson"), Array.from({ length: 40 }, (_, i) => JSON.stringify({ turn: i, text: "T".repeat(120) })).join("\n") + "\n");
    writeFileSync(join(tightHost, "cli-stderr.log"), "STDERR_LINE\n".repeat(400));
    writeFileSync(join(rolloutDir, "rollout-1.jsonl"), JSON.stringify({ msg: "hello" }) + "\n");
    const ceiling = 3072;
    const tightRes = compressTrialArtifacts({ trialDir: tightDir, hostDir: tightHost, config: { maxToolOutputBytes: 256, artifactMaxBytes: ceiling } });
    expect(tightRes.receipt.artifact_bytes_raw).toBeLessThanOrEqual(ceiling);
    expect(tightRes.receipt.spill_truncated).toBe(true);
    expect(readArtifactJsonl(join(tightHost, "offering.jsonl.zst"))).toHaveLength(1);

    // 3. Single-member codex-sessions.tar.zst charges full 2048-byte tar overhead against artifactMaxBytes
    const tarOnlyDir = scratch("tar-budget");
    const tarRolloutDir = join(tarOnlyDir, "host", "codex-sessions", "sessions");
    mkdirSync(tarRolloutDir, { recursive: true });
    writeFileSync(join(tarRolloutDir, "rollout-tiny.jsonl"), "a\n");
    const smallTar = compressTrialArtifacts({ trialDir: tarOnlyDir, config: { artifactMaxBytes: 1500 } });
    expect(smallTar.receipt.artifact_bytes_raw).toBeLessThanOrEqual(1500);
    expect(smallTar.receipt.spill_truncated).toBe(true);
    const fitTar = compressTrialArtifacts({ trialDir: tarOnlyDir, config: { artifactMaxBytes: 2048 } });
    expect(fitTar.receipt.artifact_bytes_raw).toBe(2048);
    expect(fitTar.receipt.spill_truncated).toBe(false);

    // 4. Streaming plain stderr log hashes complete original content incrementally
    const bigLogDir = scratch("big-stderr");
    mkdirSync(join(bigLogDir, "host"), { recursive: true });
    const bigStderr = "LOG_CHUNK_0123456789\n".repeat(100_000);
    const expectedStderrSha = createHash("sha256").update(bigStderr, "utf8").digest("hex");
    writeFileSync(join(bigLogDir, "host", "cli-stderr.log"), bigStderr);
    const logRes = compressTrialArtifacts({ trialDir: bigLogDir, config: { maxToolOutputBytes: 1024, artifactMaxBytes: 8192 } });
    expect(logRes.receipt.artifact_bytes_raw).toBeLessThanOrEqual(8192);
    const decodedLog = JSON.parse(readArtifactText(join(bigLogDir, "host", "cli-stderr.log.zst")));
    expect(decodedLog).toEqual({
      truncated: true,
      original_bytes: Buffer.byteLength(bigStderr, "utf8"),
      sha256: expectedStderrSha,
    });

    // 5. runTrial finish() catches artifact compression failures and still writes trial.json
    const failDir = scratch("trial-compress-err");
    const tasksDir = scratch("trial-compress-tasks");
    mkdirSync(join(failDir, "host"), { recursive: true });
    writeFileSync(join(failDir, "host", "transcript.ndjson"), '{"ok":true}\n');
    mkdirSync(join(failDir, "host", "transcript.jsonl.zst"), { recursive: true });
    const fakeSandbox: Sandbox = {
      isolation: "process",
      workPath: (w) => w,
      fixturesPath: (f) => f,
      homePath: (d) => d,
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: () => ({
        exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        spawn: () => { throw new Error("unused"); },
        stop: () => {},
      }),
    };
    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "after", round: 1, trial: 0 },
      task: { id: "t1", prompt: "hi" },
      tasksDir,
      sandbox: fakeSandbox,
      dir: failDir,
      timeoutS: 60,
      artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 4096 },
      agent: {
        run: async () => ({
          turns: ["DONE"],
          termination: { kind: "completed" },
          opened: true,
          files_read: [],
          asked: [],
          usage: null,
          cost_micros: null,
          agent_turns: 1,
          loaded_bytes: null,
        }),
      },
    });
    expect(run.record.termination).toEqual({ kind: "completed" });
    expect(existsSync(join(failDir, "trial.json"))).toBe(true);
    const trialJson = JSON.parse(readFileSync(join(failDir, "trial.json"), "utf8")) as { logs?: { artifacts_error?: string } };
    expect(trialJson.logs?.artifacts_error).toBeTruthy();
  });

  test("Pass 2 regressions: archivePut keeps per-file decode limit independent of aggregate receipt, stale codex-sessions.tar.zst is removed when budget drops, failed recompression invalidates stale receipt, and claudeCodeDriver keeps completed termination on compression error", async () => {
    // 1. archivePut per-file decodeLimit is NOT inflated by run-wide opts.artifacts.artifact_bytes_raw
    const decDir = scratch("decode-limit");
    mkdirSync(join(decDir, "t1", "host"), { recursive: true });
    writeFileSync(join(decDir, "t1", "host", "transcript.jsonl.zst"), zstdCompress("A".repeat(4096)));
    const sealedId = await generateX25519Identity();
    const recipients: Recipients = { open: [await identityToRecipient(sealedId)], sealed: [await identityToRecipient(sealedId)] };
    const store = openStore(s3Env);
    await expect(
      archivePut({
        dir: decDir,
        runId: "run-decode-cap",
        loop: "pr0b",
        sealed: false,
        store,
        recipients,
        env: s3Env,
        maxArtifactDecompressBytes: 1024,
        artifacts: { artifact_bytes_raw: 100_000_000, artifact_bytes_compressed: 1000, artifact_sha256: "a".repeat(64) },
      }),
    ).rejects.toThrow(ArchiveError);

    // 2. Recompression removes stale codex-sessions.tar.zst when larger offering.jsonl leaves <1024 bytes for tar
    const staleTarDir = scratch("stale-tar");
    const staleHost = join(staleTarDir, "host");
    const staleRollout = join(staleHost, "codex-sessions", "sessions");
    mkdirSync(staleRollout, { recursive: true });
    writeFileSync(join(staleHost, "offering.jsonl"), JSON.stringify({ turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["a"], target_offered: false, latency_ms: 1, error_code: null }) + "\n");
    writeFileSync(join(staleRollout, "rollout-1.jsonl"), JSON.stringify({ ok: true }) + "\n");
    const pass1 = compressTrialArtifacts({ trialDir: staleTarDir, hostDir: staleHost, config: { artifactMaxBytes: 3000 } });
    expect(existsSync(join(staleHost, "codex-sessions.tar.zst"))).toBe(true);
    expect(pass1.entries.some((e) => e.relPath.endsWith("codex-sessions.tar.zst"))).toBe(true);
    // Grow offering.jsonl past 2200 bytes so remaining ceiling < 1024 bytes
    const manyRows = Array.from({ length: 18 }, (_, i) =>
      JSON.stringify({ turn: i + 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["skill-" + i], target_offered: false, latency_ms: 1, error_code: null }),
    ).join("\n") + "\n";
    writeFileSync(join(staleHost, "offering.jsonl"), manyRows);
    const pass2 = compressTrialArtifacts({ trialDir: staleTarDir, hostDir: staleHost, config: { artifactMaxBytes: 3000 } });
    expect(pass2.receipt.spill_truncated).toBe(true);
    expect(pass2.entries.some((e) => e.relPath.endsWith("codex-sessions.tar.zst"))).toBe(false);
    expect(existsSync(join(staleHost, "codex-sessions.tar.zst"))).toBe(false);

    // 3. Failed recompression after sandbox telemetry update invalidates stale adapter artifactReceipt instead of publishing a mismatched digest
    const recompressDir = scratch("recompress-invalidate");
    const tasksDir = scratch("recompress-tasks");
    const homeDir = scratch("recompress-home");
    mkdirSync(join(recompressDir, "host"), { recursive: true });
    writeFileSync(join(homeDir, "hook-offering.jsonl"), JSON.stringify({ turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["s1"], target_offered: false, latency_ms: 2, error_code: null }) + "\n");
    // Block offering.jsonl.zst with a directory so recompression fails in finish()
    mkdirSync(join(recompressDir, "host", "offering.jsonl.zst"), { recursive: true });
    const fakeSandbox: Sandbox = {
      isolation: "process",
      workPath: (w) => w,
      fixturesPath: (f) => f,
      homePath: () => homeDir,
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: () => ({
        exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        spawn: () => { throw new Error("unused"); },
        stop: () => {},
      }),
    };
    const recompressRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "after", round: 1, trial: 0 },
      task: { id: "t1", prompt: "hi" },
      tasksDir,
      sandbox: fakeSandbox,
      dir: recompressDir,
      timeoutS: 60,
      offering: { mode: "keyword", sandboxTelemetryRelPath: "hook-offering.jsonl" },
      artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 4096 },
      agent: {
        run: async () => ({
          turns: ["DONE"],
          termination: { kind: "completed" },
          opened: true,
          files_read: [],
          asked: [],
          usage: null,
          cost_micros: null,
          agent_turns: 1,
          loaded_bytes: null,
          artifacts: { artifact_bytes_raw: 10, artifact_bytes_compressed: 8, artifact_sha256: "b".repeat(64) },
        }),
      },
    });
    expect(recompressRun.record.termination).toEqual({ kind: "completed" });
    expect(recompressRun.record.artifacts).toBeUndefined();
    expect(recompressRun.artifacts).toBeUndefined();
    const recompressJson = JSON.parse(readFileSync(join(recompressDir, "trial.json"), "utf8")) as { record: { artifacts?: unknown }; logs?: { artifacts_error?: string } };
    expect(recompressJson.record.artifacts).toBeUndefined();
    expect(recompressJson.logs?.artifacts_error).toBeTruthy();

    // 4. claudeCodeDriver preserves termination.kind === "completed" when artifact compression fails (matches codexDriver)
    const ccFailOut = scratch("cc-art-fail");
    mkdirSync(join(ccFailOut, "transcript.jsonl.zst"), { recursive: true });
    const ccDriver = claudeCodeDriver({
      model: "claude-opus-5-5",
      provider: "anthropic",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s1", token: "gse_" + "f".repeat(43) },
      skill: null,
      out: ccFailOut,
      artifacts: { maxToolOutputBytes: 256, artifactMaxBytes: 4096 },
      query: (() => {
        async function* stream() {
          yield { type: "assistant", message: { content: [{ type: "text", text: "all good" }] } };
          yield { type: "result", subtype: "success", num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } };
        }
        return stream();
      }) as never,
    });
    const ccOutcome = await ccDriver.run(
      { exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }), spawn: () => { throw new Error("unused"); }, stop: () => {} },
      { id: "t-art-fail", prompt: "hello" },
      30_000,
    );
    expect(ccOutcome.termination).toEqual({ kind: "completed" });
    expect(ccOutcome.artifacts).toBeUndefined();
    expect(readFileSync(join(ccFailOut, "cli-stderr.log"), "utf8")).toContain("artifact compression failed");
  });

  test("archivePut verifies caller-supplied opts.artifacts against archived .zst bytes and rejects mismatches before upload", async () => {
    const dir = scratch("archive-verify-caller-artifacts");
    const hostDir = join(dir, "t1", "host");
    mkdirSync(hostDir, { recursive: true });
    const rawText = JSON.stringify({ turn: 1, text: "hello" }) + "\n";
    const zstPath = join(hostDir, "transcript.jsonl.zst");
    const zstBytes = zstdCompress(rawText);
    writeFileSync(zstPath, zstBytes);
    const actualSha = createHash("sha256").update(zstBytes).digest("hex");
    const matching = {
      artifact_bytes_raw: Buffer.byteLength(rawText, "utf8"),
      artifact_bytes_compressed: zstBytes.byteLength,
      artifact_sha256: actualSha,
    };

    const id = await generateX25519Identity();
    const recipients: Recipients = { open: [await identityToRecipient(id)], sealed: [await identityToRecipient(id)] };
    const store = openStore(s3Env);

    // Mismatched caller receipt (stale raw bytes or wrong digest) is refused with E_USAGE BEFORE uploading any blob
    const reqsBefore = stub.requests.length;
    await expect(
      archivePut({
        dir,
        runId: "run-stale-receipt",
        loop: "pr0b",
        sealed: false,
        store,
        recipients,
        env: s3Env,
        artifacts: { ...matching, artifact_bytes_raw: matching.artifact_bytes_raw + 10 },
      }),
    ).rejects.toThrow(ArchiveError);
    await expect(
      archivePut({
        dir,
        runId: "run-bad-digest",
        loop: "pr0b",
        sealed: false,
        store,
        recipients,
        env: s3Env,
        artifacts: { ...matching, artifact_sha256: "f".repeat(64) },
      }),
    ).rejects.toThrow(ArchiveError);
    expect(stub.requests.length).toBe(reqsBefore);

    // Exact matching caller receipt succeeds and records identical summary on pointer and manifest
    const ptr = await archivePut({
      dir,
      runId: "run-matching-receipt",
      loop: "pr0b",
      sealed: false,
      store,
      recipients,
      env: s3Env,
      artifacts: matching,
    });
    expect(ptr.artifacts).toEqual(matching);
    const manifest = await loadManifest(store, ptr, [id]);
    expect(manifest.artifacts).toEqual(matching);
  });
});
