// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  JudgmentPrivacyError,
  assertValidSealedRoot,
  canonicalizePrRef,
  checkDiagnosticHoldoutDisjointness,
  parseStrictIsoTimestampMs,
  scanForPrivacyLeaks,
  sha256Text,
  validatePreDecisionRecord,
} from "../../../src/scoring/judgment-eval/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

describe("judgment-eval privacy, sealed-root, and disjointness guards", () => {
  test("assertValidSealedRoot rejects in-repo paths, symlinks into repo, missing dirs, and files", () => {
    expect(() => assertValidSealedRoot(REPO_ROOT, REPO_ROOT)).toThrow(JudgmentPrivacyError);
    expect(() => assertValidSealedRoot(join(REPO_ROOT, "src"), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    expect(() => assertValidSealedRoot(join(REPO_ROOT, "does-not-exist-inside"), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    expect(() => assertValidSealedRoot(join(REPO_ROOT, "..sealed"), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    expect(() => assertValidSealedRoot("", REPO_ROOT)).toThrow(JudgmentPrivacyError);

    expect(() => assertValidSealedRoot(dirname(REPO_ROOT), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    expect(() => assertValidSealedRoot("/", REPO_ROOT)).toThrow(JudgmentPrivacyError);

    const outside = mkdtempSync(join(tmpdir(), "judgment-sealed-test-"));
    const outsideAliasParent = mkdtempSync(join(tmpdir(), "judgment-sealed-alias-"));
    try {
      expect(assertValidSealedRoot(outside, REPO_ROOT)).toBe(realpathSync(outside));

      const outsideLink = join(outsideAliasParent, "symlink-to-outside");
      symlinkSync(outside, outsideLink);
      expect(assertValidSealedRoot(outsideLink, REPO_ROOT)).toBe(realpathSync(outside));

      const filePath = join(outside, "not-a-dir.txt");
      writeFileSync(filePath, "hello");
      expect(() => assertValidSealedRoot(filePath, REPO_ROOT)).toThrow(JudgmentPrivacyError);

      const escapeLink = join(outside, "link-into-repo");
      symlinkSync(join(REPO_ROOT, "src"), escapeLink);
      expect(() => assertValidSealedRoot(escapeLink, REPO_ROOT)).toThrow(JudgmentPrivacyError);

      const ancestorLink = join(outside, "link-to-ancestor");
      symlinkSync(dirname(REPO_ROOT), ancestorLink);
      expect(() => assertValidSealedRoot(ancestorLink, REPO_ROOT)).toThrow(JudgmentPrivacyError);

      const dotDotDir = join(outside, "..sealed");
      mkdirSync(dotDotDir);
      expect(() => assertValidSealedRoot(dotDotDir, outside)).toThrow(JudgmentPrivacyError);

      expect(() => assertValidSealedRoot(join(outside, "missing-subdir"), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(outsideAliasParent, { recursive: true, force: true });
    }
  });

  test("rejects post-cutoff timestamps, leaked outcome keys, private drive paths, secrets, and forbidden names", () => {
    expect(parseStrictIsoTimestampMs("2026-02-31T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-12-20T06:00:00Z")).not.toBeNull();

    const clean = validatePreDecisionRecord({
      packet_id: "clean-01",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      context: "Checked at 2026-12-20T05:30:00Z with zero leaks.",
    });
    expect(clean.ok).toBe(true);
    expect(clean.violations).toEqual([]);

    const postCutoff = validatePreDecisionRecord({
      packet_id: "bad-ts",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      context: "Follow-up logged at 2026-12-20T06:00:01Z.",
    });
    expect(postCutoff.ok).toBe(false);
    expect(postCutoff.violations.some((v) => v.startsWith("post-cutoff-timestamp"))).toBe(true);

    const postCutoffSpace = validatePreDecisionRecord({
      packet_id: "bad-ts-space",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      context: "Follow-up at 2026-12-20 07:00:00z.",
    });
    expect(postCutoffSpace.ok).toBe(false);

    const leakedKey = validatePreDecisionRecord({
      packet_id: "bad-key",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      nested: [{ FINAL_DISPOSITION: "merged", ground_truth_archetype: "loop" }],
    });
    expect(leakedKey.ok).toBe(false);
    expect(leakedKey.violations.some((v) => v.includes("FINAL_DISPOSITION"))).toBe(true);
    expect(leakedKey.violations.some((v) => v.includes("ground_truth_archetype"))).toBe(true);

    const leakedDrive = validatePreDecisionRecord({
      packet_id: "bad-drive",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      context: "Copied from " + "drive://" + "private-folder/notes.md",
    });
    expect(leakedDrive.ok).toBe(false);
    expect(leakedDrive.violations.some((v) => v.startsWith("private-drive-path"))).toBe(true);

    const leakedOutcomeProse = validatePreDecisionRecord({
      packet_id: "bad-prose",
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      context: "This pull request eventually merged cleanly after five rounds.",
    });
    expect(leakedOutcomeProse.ok).toBe(false);
    expect(leakedOutcomeProse.violations.some((v) => v.startsWith("outcome-leak-prose"))).toBe(true);

    const syntheticToken = ["ghp", "_", "A".repeat(38)].join("");
    expect(scanForPrivacyLeaks("token " + syntheticToken)).toContain("github-token");

    const forbiddenHit = validatePreDecisionRecord(
      {
        packet_id: "bad-name",
        cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
        context: "Reviewer SampleForbiddenAlias approved the draft.",
      },
      { forbiddenNames: ["sampleforbiddenalias"] },
    );
    expect(forbiddenHit.ok).toBe(false);
    expect(forbiddenHit.violations).toEqual(["forbidden-name@$.context"]);
  });

  test("checkDiagnosticHoldoutDisjointness blocks ID, PR, commit SHA, thread ref, and content digest overlaps", () => {
    const registry = {
      diagnostic_ids: ["DIAG-01", "BF-042"],
      diagnostic_id_sha256s: [sha256Text("diag-hashed-99")],
      diagnostic_pr_refs: ["example-org/repo#101"],
      diagnostic_pr_sha256s: [sha256Text("example-org/repo#202")],
      diagnostic_commit_shas: ["abcdef1234567890abcdef1234567890abcdef12"],
      diagnostic_thread_refs: ["THREAD-77"],
      diagnostic_content_sha256s: [sha256Text("old-content")],
    };

    const disjoint = checkDiagnosticHoldoutDisjointness(
      [
        {
          item_id: "FRESH-01",
          pr_refs: ["example-org/repo#901"],
          commit_shas: ["1111111222222233333334444444555555566666"],
          thread_refs: ["THREAD-901"],
          content_sha256: sha256Text("fresh-content"),
        },
      ],
      registry,
    );
    expect(disjoint.ok).toBe(true);
    expect(disjoint.overlaps).toEqual([]);

    const colliding = checkDiagnosticHoldoutDisjointness(
      [
        { item_id: "bf-042", pr_refs: ["EXAMPLE-ORG/REPO#202"] },
        { item_id: "diag-hashed-99", commit_shas: ["abcdef123456"], thread_refs: ["thread-77"] },
        { item_id: "FRESH-DUP", content_sha256: sha256Text("old-content") },
        { item_id: "fresh-dup" },
      ],
      registry,
    );
    expect(colliding.ok).toBe(false);
    expect(colliding.overlaps.map((o) => o.field)).toEqual([
      "id",
      "pr_ref",
      "id",
      "commit_sha",
      "thread_ref",
      "content_sha256",
      "id",
    ]);
    for (const ov of colliding.overlaps) {
      expect(ov.value_sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const hashOnlyRegistry = {
      diagnostic_commit_sha256s: [sha256Text("abcdef1234567890abcdef1234567890abcdef12")],
    };
    expect(
      checkDiagnosticHoldoutDisjointness(
        [{ item_id: "FRESH-FULL-SHA", commit_shas: ["1111111222222233333334444444555555566666"] }],
        hashOnlyRegistry,
      ).ok,
    ).toBe(true);
    const abbrevAgainstHashed = checkDiagnosticHoldoutDisjointness(
      [{ item_id: "FRESH-ABBREV-SHA", commit_shas: ["abcdef123456"] }],
      hashOnlyRegistry,
    );
    expect(abbrevAgainstHashed.ok).toBe(false);
    expect(abbrevAgainstHashed.overlaps[0]?.field).toBe("commit_sha");

    expect(canonicalizePrRef("https://github.com/Example-Org/Repo/pull/101/files")).toBe("example-org/repo#101");
    expect(canonicalizePrRef("Example-Org/Repo/pull/202#discussion_r1")).toBe("example-org/repo#202");
    const urlOverlap = checkDiagnosticHoldoutDisjointness(
      [
        { item_id: "FRESH-URL-1", pr_refs: ["https://github.com/example-org/repo/pull/101/files"] },
        { item_id: "FRESH-URL-2", pr_refs: ["https://github.com/example-org/repo/pull/202"] },
      ],
      registry,
    );
    expect(urlOverlap.ok).toBe(false);
    expect(urlOverlap.overlaps.map((o) => o.field)).toEqual(["pr_ref", "pr_ref"]);
  });

  test("scans object keys, built-in containers, ISO variants, shared DAGs, cycles, and prose slash/tilde prefixes", () => {
    expect(scanForPrivacyLeaks("/review found 0 blocking issues")).toEqual([]);
    expect(scanForPrivacyLeaks("~12 lines changed")).toEqual([]);
    expect(scanForPrivacyLeaks("/api/v1/checkout returns 500 on empty cart after round 1 patch.")).toEqual([]);
    expect(scanForPrivacyLeaks("/etc/passwd")).toContain("machine-path");
    expect(scanForPrivacyLeaks("~/private-notes")).toContain("machine-path");
    expect(scanForPrivacyLeaks(["", "Volumes", "External Drive", "sealed", "key.json"].join("/"))).toContain("machine-path");
    expect(scanForPrivacyLeaks(["", "My Drive", "sealed.json"].join("/"))).toContain("machine-path");
    expect(scanForPrivacyLeaks(["C:", "Users", "bob", "My Files", "notes.md"].join("\\"))).toContain("machine-path");
    const fileUri = ["file://", "home", "alice", "sealed", "trace.json"].join("/");
    expect(scanForPrivacyLeaks("at load (" + fileUri + ":12:3)")).toContain("file-uri-machine-path");
    expect(validatePreDecisionRecord({ cutoff_timestamp_utc: "2026-12-20T06:00:00Z", u: new URL(fileUri) }).ok).toBe(false);
    const winProse = "Loaded from " + ["C:", "Users", "alice", "private", "trace.json"].join("\\");
    expect(scanForPrivacyLeaks(winProse)).toContain("windows-user-path");

    const syntheticToken = ["ghp", "_", "A".repeat(38)].join("");
    const keyLeak = validatePreDecisionRecord(
      {
        cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
        severity_counts: {
          [syntheticToken]: 1,
          ["drive://private/file.md"]: 1,
          ["2026-12-21T00:00:00Z"]: 1,
          ["SampleForbiddenAlias"]: 1,
        },
      },
      { forbiddenNames: ["sampleforbiddenalias"] },
    );
    expect(keyLeak.ok).toBe(false);
    expect(keyLeak.violations.some((v) => v.startsWith("github-token@"))).toBe(true);
    expect(keyLeak.violations.some((v) => v.startsWith("private-drive-path@"))).toBe(true);
    expect(keyLeak.violations.some((v) => v.startsWith("post-cutoff-timestamp@"))).toBe(true);
    expect(keyLeak.violations.some((v) => v.startsWith("forbidden-name@"))).toBe(true);
    expect(keyLeak.violations.join(" ")).not.toContain(syntheticToken);

    const tsVariants = [
      "ts 2026-12-21t00:00:00z",
      "merged_2026-12-21T00:00:00Z",
      "Date: 2026-12-21 00:00:00 +0000",
      "2026-12-21T00:00:00+0000",
      "2026-12-20 06:00:01 Z",
      "2026-12-20 06:00:01 UTC",
      "2026-12-20 06:00:01+00",
    ];
    for (const note of tsVariants) {
      const r = validatePreDecisionRecord({ cutoff_timestamp_utc: "2026-12-20T06:00:00Z", note });
      expect(r.ok).toBe(false);
      expect(r.violations.some((v) => v.startsWith("post-cutoff-timestamp@"))).toBe(true);
    }

    class CustomBox { constructor(public secret: string) {} }
    const containerLeaks = validatePreDecisionRecord({
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      dt: new Date("2099-01-01T00:00:00Z"),
      map: new Map([[syntheticToken, 1]]),
      set: new Set(["drive://private/x"]),
      url: new URL("https://example.test/jam_0123456789ABCD"),
      re: /eventually merged/i,
      err: new Error("eventually merged at 2026-12-21T00:00:00Z"),
      bytes: new Uint8Array([1, 2, 3]),
      box: new CustomBox("hidden"),
    });
    expect(containerLeaks.ok).toBe(false);
    expect(containerLeaks.violations.some((v) => v.includes("post-cutoff-timestamp@$.dt"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("github-token@$.map"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("private-drive-path@$.set"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("internal-thread-id@$.url"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("outcome-leak-prose@$.re"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("outcome-leak-prose@$.err.message"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("unsupported-binary-object@$.bytes"))).toBe(true);
    expect(containerLeaks.violations.some((v) => v.includes("unsupported-object-type@$.box"))).toBe(true);

    const childErr = new Error("PR eventually merged at 2026-12-21T01:00:00Z");
    childErr.stack = "";
    const aggErr = new AggregateError([childErr], "batch failed");
    aggErr.stack = "";
    const aggRes = validatePreDecisionRecord({ cutoff_timestamp_utc: "2026-12-20T05:00:00Z", err: aggErr });
    expect(aggRes.ok).toBe(false);
    expect(aggRes.violations.some((v) => v.includes("outcome-leak-prose@$.err.errors[0].message"))).toBe(true);

    const sharedSev = { critical: 0, high: 1 };
    const dagRes = validatePreDecisionRecord({
      cutoff_timestamp_utc: "2026-12-20T06:00:00Z",
      rounds: [{ sev: sharedSev }, { sev: sharedSev }],
    });
    expect(dagRes.ok).toBe(true);
    expect(dagRes.violations).toEqual([]);

    const cyclic: Record<string, unknown> = { cutoff_timestamp_utc: "2026-12-20T06:00:00Z" };
    cyclic.self = cyclic;
    const cyclicRes = validatePreDecisionRecord(cyclic);
    expect(cyclicRes.ok).toBe(false);
    expect(cyclicRes.violations.some((v) => v.startsWith("cyclic-reference@"))).toBe(true);
  });
});
