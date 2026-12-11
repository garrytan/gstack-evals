import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeReward,
  DeliverableStageError,
  stageSeparateDeliverables,
  writeRewardBundle,
} from "../../src/trial/reward.ts";

const roots: string[] = [];
const scratch = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-reward-" + name + "-"));
  roots.push(dir);
  return dir;
};
afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("stageSeparateDeliverables", () => {
  test("copies only declared deliverable paths and globs, computes deterministic SHA-256 digests, and excludes undeclared files", () => {
    const root = scratch("positive");
    const src = join(root, "src");
    const dst = join(root, "dst");
    mkdirSync(join(src, "dist", "nested"), { recursive: true });
    mkdirSync(join(src, "reports"), { recursive: true });
    mkdirSync(join(src, ".git"), { recursive: true });

    writeFileSync(join(src, "dist", "app.js"), "export const x = 1;\n");
    writeFileSync(join(src, "dist", "nested", "util.js"), "export const y = 2;\n");
    writeFileSync(join(src, "dist", "ignored.map"), "sourcemap");
    writeFileSync(join(src, "reports", "summary.json"), '{"ok":true}\n');
    writeFileSync(join(src, "reports", "r-1.txt"), "one");
    writeFileSync(join(src, "reports", "r-12.txt"), "twelve");
    writeFileSync(join(src, "scratch.tmp"), "undeclared");
    writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/main\n");
    // In-tree symlink to a regular file inside srcDir is resolved and copied as regular bytes
    symlinkSync("./summary.json", join(src, "reports", "latest.json"));

    const res = stageSeparateDeliverables(src, dst, [
      "dist/**/*.js",
      "reports/summary.json",
      "reports/latest.json",
      "reports/r-?.txt",
      "missing/file.txt",
    ]);

    expect(res.submission_exists).toBe(true);
    expect(res.missing).toEqual(["missing/file.txt"]);
    expect(res.artifacts.map((a) => a.path)).toEqual([
      "dist/app.js",
      "dist/nested/util.js",
      "reports/latest.json",
      "reports/r-1.txt",
      "reports/summary.json",
    ]);
    expect(res.artifacts[0]!.sha256).toBe(sha("export const x = 1;\n"));
    expect(res.artifacts[2]!.sha256).toBe(sha('{"ok":true}\n'));

    expect(existsSync(join(dst, "dist", "app.js"))).toBe(true);
    expect(existsSync(join(dst, "dist", "ignored.map"))).toBe(false);
    expect(existsSync(join(dst, "reports", "r-12.txt"))).toBe(false);
    expect(existsSync(join(dst, "scratch.tmp"))).toBe(false);
    expect(existsSync(join(dst, ".git"))).toBe(false);

    // Deterministic regrade digest across repeated staging runs
    const dst2 = join(root, "dst2");
    const res2 = stageSeparateDeliverables(src, dst2, [
      "reports/r-?.txt",
      "dist/**/*.js",
      "reports/summary.json",
      "reports/latest.json",
      "missing/file.txt",
    ]);
    expect(res2.regrade_inputs_sha256).toBe(res.regrade_inputs_sha256);
    expect(res2.regrade_inputs_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("records missing deliverables without throwing when agent produced nothing", () => {
    const root = scratch("missing");
    const src = join(root, "src");
    const dst = join(root, "dst");
    mkdirSync(src, { recursive: true });
    const res = stageSeparateDeliverables(src, dst, ["dist/out.bin", "reports/*.json"]);
    expect(res.submission_exists).toBe(false);
    expect(res.artifacts).toEqual([]);
    expect(res.missing).toEqual(["dist/out.bin", "reports/*.json"]);
    expect(res.regrade_inputs_sha256).toBe(sha(""));
  });

  test("refuses path traversal, absolute paths, .git references, and overlapping directories", () => {
    const root = scratch("traversal");
    const src = join(root, "src");
    const dst = join(root, "dst");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(root, "outside.txt"), "secret");

    for (const bad of [
      "../outside.txt",
      "a/../../outside.txt",
      "/etc/passwd",
      "C:/windows/system.ini",
      "a\\b.txt",
      ".git/HEAD",
      ".git/**",
      "",
      "   ",
      ".",
      "a/\0/b",
    ]) {
      expect(() => stageSeparateDeliverables(src, dst, [bad])).toThrow(DeliverableStageError);
    }
    expect(() => stageSeparateDeliverables(src, dst, [])).toThrow(DeliverableStageError);
    expect(() => stageSeparateDeliverables(src, src, ["a.txt"])).toThrow(DeliverableStageError);
    expect(() => stageSeparateDeliverables(src, join(src, "sub"), ["a.txt"])).toThrow(DeliverableStageError);
  });

  test("refuses symlink escapes (absolute, relative, dangling, chained, directory symlink, cycle, and .git target)", () => {
    const root = scratch("symlinks");
    const outsideFile = join(root, "secret.txt");
    const outsideDir = join(root, "outside-dir");
    writeFileSync(outsideFile, "top-secret");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "leak.txt"), "leaked");

    const makeCase = (name: string, setup: (src: string) => void, patterns: string[]) => {
      const src = join(root, "src-" + name);
      const dst = join(root, "dst-" + name);
      mkdirSync(src, { recursive: true });
      setup(src);
      expect(() => stageSeparateDeliverables(src, dst, patterns)).toThrow(DeliverableStageError);
    };

    // 1. Absolute symlink outside srcDir (literal + glob)
    makeCase("abs-lit", (s) => symlinkSync(outsideFile, join(s, "out.txt")), ["out.txt"]);
    makeCase("abs-glob", (s) => symlinkSync(outsideFile, join(s, "out.txt")), ["*.txt"]);

    // 2. Relative .. symlink escape
    makeCase("rel-lit", (s) => symlinkSync("../secret.txt", join(s, "out.txt")), ["out.txt"]);
    makeCase("rel-glob", (s) => symlinkSync("../secret.txt", join(s, "out.txt")), ["**/*.txt"]);

    // 3. Dangling symlink pointing outside srcDir
    makeCase("dangling-out", (s) => symlinkSync("../does-not-exist", join(s, "out.txt")), ["out.txt"]);

    // 4. Symlinked parent directory pointing outside srcDir (literal + glob)
    makeCase("dir-lit", (s) => symlinkSync(outsideDir, join(s, "linked")), ["linked/leak.txt"]);
    makeCase("dir-glob", (s) => symlinkSync(outsideDir, join(s, "linked")), ["linked/*.txt"]);
    makeCase("dir-deep", (s) => symlinkSync(outsideDir, join(s, "linked")), ["**/*.txt"]);

    // 5. Chained symlink escape
    makeCase(
      "chain",
      (s) => {
        symlinkSync("../secret.txt", join(s, "hop.txt"));
        symlinkSync("./hop.txt", join(s, "out.txt"));
      },
      ["out.txt"],
    );

    // 6. Symlink cycle
    makeCase(
      "cycle",
      (s) => {
        symlinkSync("./b.txt", join(s, "a.txt"));
        symlinkSync("./a.txt", join(s, "b.txt"));
      },
      ["a.txt"],
    );

    // 7. Symlink pointing into .git inside srcDir
    makeCase(
      "dotgit",
      (s) => {
        mkdirSync(join(s, ".git"), { recursive: true });
        writeFileSync(join(s, ".git", "config"), "[core]");
        symlinkSync("./.git/config", join(s, "out.txt"));
      },
      ["out.txt"],
    );

    // 8. Unrelated escaping symlink outside declared scope does not break valid staging
    const scopedSrc = join(root, "src-scoped");
    const scopedDst = join(root, "dst-scoped");
    mkdirSync(join(scopedSrc, "dist"), { recursive: true });
    mkdirSync(join(scopedSrc, "unrelated"), { recursive: true });
    writeFileSync(join(scopedSrc, "dist", "ok.js"), "1");
    symlinkSync(outsideFile, join(scopedSrc, "unrelated", "bad.txt"));
    const scopedRes = stageSeparateDeliverables(scopedSrc, scopedDst, ["dist/*.js"]);
    expect(scopedRes.artifacts.map((a) => a.path)).toEqual(["dist/ok.js"]);
  });

  test("refuses non-regular FIFO files matched as deliverables", () => {
    const root = scratch("fifo");
    const src = join(root, "src");
    const dst = join(root, "dst");
    mkdirSync(src, { recursive: true });
    const fifoPath = join(src, "pipe.out");
    const mk = spawnSync("mkfifo", [fifoPath]);
    if (mk.status !== 0) return;
    expect(() => stageSeparateDeliverables(src, dst, ["pipe.out"])).toThrow(DeliverableStageError);
    expect(() => stageSeparateDeliverables(src, join(root, "dst2"), ["*.out"])).toThrow(DeliverableStageError);
  });

  test("refuses non-empty staging destination, preserves executable bits, and enforces byte limits", () => {
    const root = scratch("hardening");
    const src = join(root, "src");
    const dst = join(root, "dst");
    mkdirSync(join(src, "bin"), { recursive: true });
    const scriptPath = join(src, "bin", "tool.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
    chmodSync(scriptPath, 0o755);

    const staged = stageSeparateDeliverables(src, dst, ["bin/tool.sh"]);
    expect(staged.artifacts[0]!.mode).toBe(0o755);
    expect(statSync(join(dst, "bin", "tool.sh")).mode & 0o111).toBe(0o111);

    // Reusing a non-empty staging directory must fail closed to prevent stale deliverable leaks
    expect(() => stageSeparateDeliverables(src, dst, ["bin/tool.sh"])).toThrow("must be empty");

    // Enforces per-file and aggregate size limits before reading files into memory
    expect(() => stageSeparateDeliverables(src, join(root, "dst-small"), ["bin/tool.sh"], { maxFileBytes: 4 })).toThrow(
      "maxFileBytes",
    );
    expect(() => stageSeparateDeliverables(src, join(root, "dst-tot"), ["bin/tool.sh"], { maxTotalBytes: 4 })).toThrow(
      "maxTotalBytes",
    );
  });
});

describe("writeRewardBundle and multi-channel partial credit", () => {
  const digest = sha("staged-artifact-manifest");
  const ts = "2026-12-11T16:00:00.000Z";

  test("emits Harbor-compatible reward.json and grading.json with exact partial-credit math", () => {
    const dir = scratch("bundle");

    // Full pass: 1.0, pass = 1
    const full = writeRewardBundle(join(dir, "full"), {
      submission_exists: true,
      build_ok: true,
      checks: [
        { id: "c1", passed: true, measured: 10, limit: 15 },
        { id: "c2", passed: true },
        { id: "c3", passed: true },
        { id: "c4", passed: true },
      ],
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
      task_id: "task-alpha",
      staged_artifacts: [{ path: "dist/out.js", sha256: digest, bytes: 128 }],
    });
    expect(full.reward).toEqual({
      schema_version: 1,
      reward: 1,
      pass: 1,
      submission_exists: true,
      build_ok: true,
      checks_passed: 4,
      checks_total: 4,
      overall_score: 1,
      infra_error: null,
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
    });
    expect(JSON.parse(readFileSync(full.rewardPath, "utf8"))).toEqual(full.reward);
    const gradingDisk = JSON.parse(readFileSync(full.gradingPath, "utf8"));
    expect(gradingDisk.task_id).toBe("task-alpha");
    expect(gradingDisk.verifier_mode).toBe("separate");
    expect(gradingDisk.checks).toHaveLength(4);
    expect(gradingDisk.staged_artifacts).toHaveLength(1);
    expect(readdirSync(join(dir, "full")).sort()).toEqual(["grading.json", "reward.json"]);

    // Partial credit: 2/4 checks pass -> pass = 0, overall_score = 0.1 + 0.2 + 0.7 * 0.5 = 0.65
    const partial = computeReward({
      submission_exists: true,
      build_ok: true,
      checks_passed: 2,
      checks_total: 4,
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
    });
    expect(partial.reward.pass).toBe(0);
    expect(partial.reward.reward).toBe(0);
    expect(partial.reward.overall_score).toBe(0.65);

    // Build ok, 0/4 checks -> 0.3
    expect(
      computeReward({
        submission_exists: true,
        build_ok: true,
        checks_passed: 0,
        checks_total: 4,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }).reward.overall_score,
    ).toBe(0.3);

    // Submission exists only, build failed -> 0.1
    expect(
      computeReward({
        submission_exists: true,
        build_ok: false,
        checks_passed: 0,
        checks_total: 4,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }).reward.overall_score,
    ).toBe(0.1);

    // No submission -> 0
    expect(
      computeReward({
        submission_exists: false,
        build_ok: false,
        checks_passed: 0,
        checks_total: 4,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }).reward.overall_score,
    ).toBe(0);

    // Weighted checks: 3/4 weight passed -> 0.1 + 0.2 + 0.7 * 0.75 = 0.825, strict binary pass = 0
    const weighted = computeReward({
      submission_exists: true,
      build_ok: true,
      checks: [
        { id: "major", passed: true, weight: 3 },
        { id: "minor", passed: false, weight: 1 },
      ],
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
    });
    expect(weighted.reward.pass).toBe(0);
    expect(weighted.reward.overall_score).toBe(0.825);

    // Infra error forces pass = 0 and overall_score = 0
    const infra = computeReward({
      submission_exists: true,
      build_ok: true,
      checks_passed: 4,
      checks_total: 4,
      infra_error: "oom_killed",
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
    });
    expect(infra.reward.pass).toBe(0);
    expect(infra.reward.overall_score).toBe(0);
    expect(infra.reward.infra_error).toBe("oom_killed");
  });

  test("rejects contradictory or invalid reward bundle inputs", () => {
    expect(() =>
      computeReward({
        pass: 1,
        submission_exists: true,
        build_ok: true,
        checks_passed: 3,
        checks_total: 4,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }),
    ).toThrow("cannot record pass=1");

    expect(() =>
      computeReward({
        pass: 1,
        submission_exists: true,
        build_ok: true,
        checks_passed: 4,
        checks_total: 4,
        infra_error: "sandbox_timeout",
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }),
    ).toThrow("cannot record pass=1");

    expect(() =>
      computeReward({
        submission_exists: true,
        build_ok: true,
        checks_passed: 5,
        checks_total: 4,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }),
    ).toThrow("checks_passed");

    expect(() =>
      computeReward({
        submission_exists: true,
        build_ok: true,
        checks: [{ id: "a", passed: true }],
        checks_passed: 0,
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }),
    ).toThrow("does not match passed check count");

    expect(() =>
      computeReward({
        submission_exists: true,
        build_ok: true,
        regrade_inputs_sha256: "not-a-sha",
        timestamp_utc: ts,
      }),
    ).toThrow("SHA-256");

    expect(() =>
      computeReward({
        submission_exists: true,
        build_ok: true,
        regrade_inputs_sha256: digest,
        timestamp_utc: "2026-12-11T16:00:00+00:00",
      }),
    ).toThrow("ISO-8601 UTC");

    expect(() =>
      computeReward({
        submission_exists: true,
        build_ok: true,
        overall_score: 0.5,
        infra_error: "container_crash",
        regrade_inputs_sha256: digest,
        timestamp_utc: ts,
      }),
    ).toThrow("overall_score must be 0");

    const dupDir = scratch("dup-reward");
    const validBundle = {
      submission_exists: true,
      build_ok: true,
      checks_passed: 1,
      checks_total: 1,
      regrade_inputs_sha256: digest,
      timestamp_utc: ts,
    };
    writeRewardBundle(dupDir, validBundle);
    expect(() => writeRewardBundle(dupDir, validBundle)).toThrow("already exists");
  });
});
