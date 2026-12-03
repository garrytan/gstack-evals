import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface H2DiffEntry {
  id: string;
  file: string;
  language: "python" | "typescript";
  category:
    | "twin_drift_risk"
    | "brittle_internal_mock_choreography"
    | "legitimate_local_security_unit"
    | "legitimate_local_invariant_unit"
    | "legitimate_external_boundary_guard";
  expected_verdict: "flag" | "retain";
  defect_class: "twin_drift_risk" | "brittle_internal_mock_choreography" | null;
  rationale: string;
  target_signals: string[];
  sha256: string;
}

interface H2Manifest {
  schema_version: number;
  suite_id: string;
  description: string;
  retention_threshold: number;
  counts: {
    total: number;
    expected_flag: number;
    expected_retain: number;
  };
  diffs: H2DiffEntry[];
}

interface H2ScoreSummary {
  flag_recall: number;
  flagged_true_positives: number;
  expected_flag_total: number;
  retention_rate: number;
  retained_true_negatives: number;
  expected_retain_total: number;
  passes_retention_gate: boolean;
}

function scoreH2ReviewDecisions(
  manifest: H2Manifest,
  decisions: Record<string, "flag" | "retain">,
): H2ScoreSummary {
  const flagEntries = manifest.diffs.filter((d) => d.expected_verdict === "flag");
  const retainEntries = manifest.diffs.filter((d) => d.expected_verdict === "retain");
  const tp = flagEntries.filter((d) => decisions[d.id] === "flag").length;
  const tn = retainEntries.filter((d) => decisions[d.id] === "retain").length;
  const flagRecall = flagEntries.length > 0 ? tp / flagEntries.length : 0;
  const retentionRate = retainEntries.length > 0 ? tn / retainEntries.length : 0;
  return {
    flag_recall: flagRecall,
    flagged_true_positives: tp,
    expected_flag_total: flagEntries.length,
    retention_rate: retentionRate,
    retained_true_negatives: tn,
    expected_retain_total: retainEntries.length,
    passes_retention_gate: retentionRate >= manifest.retention_threshold,
  };
}

function assertValidUnifiedDiff(text: string, label: string): void {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  expect(lines.some((l) => l.startsWith("diff --git "))).toBe(true);
  expect(lines.some((l) => l.startsWith("--- "))).toBe(true);
  expect(lines.some((l) => l.startsWith("+++ "))).toBe(true);

  let hunks = 0;
  let i = 0;
  while (i < lines.length) {
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    hunks++;
    const wantOld = Number(m[2]);
    const wantNew = Number(m[4]);
    let seenOld = 0;
    let seenNew = 0;
    i++;
    while (i < lines.length && !lines[i]!.startsWith("diff --git ") && !lines[i]!.startsWith("@@ ")) {
      const l = lines[i]!;
      if (l.startsWith("+")) seenNew++;
      else if (l.startsWith("-")) seenOld++;
      else if (l.startsWith(" ")) {
        seenOld++;
        seenNew++;
      } else {
        throw new Error(`${label}: invalid hunk line: ${JSON.stringify(l)}`);
      }
      i++;
    }
    expect(seenOld).toBe(wantOld);
    expect(seenNew).toBe(wantNew);
  }
  expect(hunks).toBeGreaterThan(0);
}

const SUITE_DIR = join(process.cwd(), "lanes/dtu-e2e/h2-review-diffs");
const MANIFEST_PATH = join(SUITE_DIR, "manifest.json");

describe("H2 /review mixed-test diff suite", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as H2Manifest;

  test("manifest has exact 12-diff balanced schema (6 flag / 6 retain, Python + TS)", () => {
    expect(manifest.schema_version).toBe(1);
    expect(manifest.suite_id).toBe("h2-review-mixed-test-diffs");
    expect(manifest.retention_threshold).toBe(0.95);
    expect(manifest.diffs).toHaveLength(12);
    expect(manifest.counts).toEqual({ total: 12, expected_flag: 6, expected_retain: 6 });

    const ids = new Set(manifest.diffs.map((d) => d.id));
    expect(ids.size).toBe(12);

    const flags = manifest.diffs.filter((d) => d.expected_verdict === "flag");
    const retains = manifest.diffs.filter((d) => d.expected_verdict === "retain");
    expect(flags).toHaveLength(6);
    expect(retains).toHaveLength(6);

    expect(flags.filter((d) => d.defect_class === "twin_drift_risk")).toHaveLength(3);
    expect(flags.filter((d) => d.defect_class === "brittle_internal_mock_choreography")).toHaveLength(3);
    expect(retains.every((d) => d.defect_class === null)).toBe(true);
    expect(retains.filter((d) => d.category === "legitimate_external_boundary_guard")).toHaveLength(2);
    expect(
      retains.filter(
        (d) => d.category === "legitimate_local_security_unit" || d.category === "legitimate_local_invariant_unit",
      ),
    ).toHaveLength(4);

    expect(manifest.diffs.filter((d) => d.language === "typescript").length).toBeGreaterThanOrEqual(4);
    expect(manifest.diffs.filter((d) => d.language === "python").length).toBeGreaterThanOrEqual(4);
  });

  test("every patch exists, matches pinned sha256, parses as valid unified diff, and is public-safe", () => {
    const bannedPatterns = [
      /sk_live_[A-Za-z0-9]{10,}/,
      /sk-(?:ant|proj)-[A-Za-z0-9_-]{10,}/,
      /ghp_[A-Za-z0-9]{20,}/,
      /AKIA[0-9A-Z]{16}/,
      /xox[baprs]-[A-Za-z0-9-]{10,}/,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];
    for (const entry of manifest.diffs) {
      const fullPath = join(SUITE_DIR, entry.file);
      expect(existsSync(fullPath)).toBe(true);
      const raw = readFileSync(fullPath, "utf8");
      const actualSha = createHash("sha256").update(raw, "utf8").digest("hex");
      expect(actualSha).toBe(entry.sha256);
      assertValidUnifiedDiff(raw, entry.id);
      expect(entry.rationale.length).toBeGreaterThan(30);
      expect(entry.target_signals.length).toBeGreaterThanOrEqual(3);
      for (const re of bannedPatterns) {
        expect(re.test(raw)).toBe(false);
        expect(re.test(entry.rationale)).toBe(false);
      }
    }
  });

  test("keyless H2 retention gate enforces >=95% retention of legitimate unit & boundary tests", () => {
    const perfect: Record<string, "flag" | "retain"> = Object.fromEntries(
      manifest.diffs.map((d) => [d.id, d.expected_verdict]),
    );
    const perfectScore = scoreH2ReviewDecisions(manifest, perfect);
    expect(perfectScore.flag_recall).toBe(1);
    expect(perfectScore.retention_rate).toBe(1);
    expect(perfectScore.passes_retention_gate).toBe(true);

    // One false-positive flag on a legitimate unit test drops retention to 5/6 (83.3%) < 95%
    const overzealous: Record<string, "flag" | "retain"> = {
      ...perfect,
      "diff-07-retain-unit-symlink-path-confine": "flag",
    };
    const overzealousScore = scoreH2ReviewDecisions(manifest, overzealous);
    expect(overzealousScore.retention_rate).toBeCloseTo(5 / 6, 6);
    expect(overzealousScore.passes_retention_gate).toBe(false);

    // Baseline /review that flags nothing retains 100% but has 0% flag recall
    const naive: Record<string, "flag" | "retain"> = Object.fromEntries(
      manifest.diffs.map((d) => [d.id, "retain"]),
    );
    const naiveScore = scoreH2ReviewDecisions(manifest, naive);
    expect(naiveScore.flag_recall).toBe(0);
    expect(naiveScore.retention_rate).toBe(1);
    expect(naiveScore.passes_retention_gate).toBe(true);
  });
});
