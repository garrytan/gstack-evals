// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JudgmentPrivacyError,
  assertValidSealedRoot,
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
    expect(() => assertValidSealedRoot("", REPO_ROOT)).toThrow(JudgmentPrivacyError);

    const outside = mkdtempSync(join(tmpdir(), "judgment-sealed-test-"));
    try {
      expect(assertValidSealedRoot(outside, REPO_ROOT)).toBe(outside);

      const filePath = join(outside, "not-a-dir.txt");
      writeFileSync(filePath, "hello");
      expect(() => assertValidSealedRoot(filePath, REPO_ROOT)).toThrow(JudgmentPrivacyError);

      const escapeLink = join(outside, "link-into-repo");
      symlinkSync(join(REPO_ROOT, "src"), escapeLink);
      expect(() => assertValidSealedRoot(escapeLink, REPO_ROOT)).toThrow(JudgmentPrivacyError);

      expect(() => assertValidSealedRoot(join(outside, "missing-subdir"), REPO_ROOT)).toThrow(JudgmentPrivacyError);
    } finally {
      rmSync(outside, { recursive: true, force: true });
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
  });
});
